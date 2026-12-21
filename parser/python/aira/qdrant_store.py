"""Self-hosted Qdrant VectorStore adapter (stdlib HTTP keep-alive + gRPC bulk upsert)."""

from __future__ import annotations

import http.client
import json
import time
from typing import Any, Sequence

from qdrant_client import QdrantClient
from qdrant_client.models import PointStruct

from aira.config import QdrantConfig
from aira.ports import SearchHit, VectorPoint


# ponytail: sync stdlib http.client keeps zero HTTP deps; upgrade to httpx/aiohttp pool if >50 concurrent async clients.
class _KeepAliveJsonHttp:
    """Minimal persistent JSON-over-HTTP client built strictly on stdlib `http.client`."""

    def __init__(
        self,
        host: str,
        port: int,
        *,
        api_key: str | None = None,
        timeout_s: float = 30.0,
    ) -> None:
        self._host = host
        self._port = port
        self._api_key = api_key
        self._timeout_s = timeout_s
        self._conn = http.client.HTTPConnection(host, port, timeout=timeout_s)

    def _reconnect(self) -> None:
        self.close()
        self._conn = http.client.HTTPConnection(self._host, self._port, timeout=self._timeout_s)

    def request(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        *,
        allow_404: bool = False,
    ) -> dict[str, Any]:
        payload = json.dumps(body).encode("utf-8") if body is not None else None
        headers: dict[str, str] = {}
        if payload is not None:
            headers["Content-Type"] = "application/json"
        if self._api_key:
            headers["api-key"] = self._api_key

        for attempt in range(2):
            try:
                self._conn.request(method, path, body=payload, headers=headers)
                resp = self._conn.getresponse()
                raw = resp.read()
                if resp.status == 404 and allow_404:
                    return {}
                if resp.status >= 400:
                    raise RuntimeError(
                        f"Qdrant HTTP {method} {path} failed ({resp.status}): {raw.decode('utf-8', 'replace')}"
                    )
                return json.loads(raw.decode("utf-8")) if raw else {}
            except (
                http.client.RemoteDisconnected,
                http.client.CannotSendRequest,
                ConnectionError,
            ):
                if attempt == 1:
                    raise
                self._reconnect()
        raise RuntimeError(f"Unreachable retry loop for {method} {path}")

    def close(self) -> None:
        try:
            self._conn.close()
        except Exception:
            pass


class QdrantVectorStore:
    """Implements `ports.VectorStore` using raw stdlib HTTP REST + gRPC bulk upsert."""

    def __init__(self, cfg: QdrantConfig | None = None, timeout_s: float = 60.0) -> None:
        self.cfg = cfg or QdrantConfig()
        self._http = _KeepAliveJsonHttp(
            self.cfg.host,
            self.cfg.http_port,
            api_key=self.cfg.api_key,
            timeout_s=timeout_s,
        )
        self._grpc = QdrantClient(
            host=self.cfg.host,
            port=self.cfg.http_port,
            grpc_port=self.cfg.grpc_port,
            api_key=self.cfg.api_key,
            https=False,
            prefer_grpc=True,
            timeout=int(timeout_s),
        )

    def recreate_collection(self, name: str, dim: int) -> None:
        self._http.request("DELETE", f"/collections/{name}", allow_404=True)
        body = {
            "vectors": {"size": dim, "distance": "Cosine", "on_disk": True},
            "hnsw_config": {"m": 16, "ef_construct": 100, "on_disk": False},
            "quantization_config": {
                "scalar": {"type": "int8", "quantile": 0.99, "always_ram": True}
            },
            "optimizers_config": {
                "default_segment_number": 2,  # ensure segments exceed indexing_threshold on 14-core hosts
                "indexing_threshold": 0,      # defer HNSW graph build until bulk upsert completes
            },
        }
        self._http.request("PUT", f"/collections/{name}", body)

    def upsert_batch(self, name: str, points: Sequence[VectorPoint]) -> None:
        if not points:
            return
        grpc_points = [
            PointStruct(id=p.id, vector=p.vector, payload=p.payload) for p in points
        ]
        self._grpc.upsert(collection_name=name, points=grpc_points, wait=True)

    def finalize_collection(self, name: str, expected_points: int) -> dict[str, Any]:
        self._http.request(
            "PATCH",
            f"/collections/{name}",
            {"optimizers_config": {"indexing_threshold": 10_000}},
        )
        for field_name, schema_type in (
            ("country", "keyword"),
            ("tld", "keyword"),
            ("subscription_year", "integer"),
        ):
            self._http.request(
                "PUT",
                f"/collections/{name}/index",
                {"field_name": field_name, "field_schema": schema_type},
            )

        # Wait until background optimizer actually builds HNSW + SQ (not momentary pre-tick "green").
        deadline = time.monotonic() + 180.0
        last_info: dict[str, Any] = {}
        while time.monotonic() < deadline:
            info = self.collection_info(name)
            last_info = info
            indexed = int(info.get("indexed_vectors_count") or 0)
            if info.get("status") == "green" and indexed >= int(expected_points * 0.90):
                return info
            time.sleep(0.5)
        raise RuntimeError(
            f"Timed out waiting for HNSW indexing on {name}: "
            f"status={last_info.get('status')} indexed={last_info.get('indexed_vectors_count')}"
        )

    def query(
        self,
        name: str,
        vector: Sequence[float],
        limit: int,
        *,
        with_vector: bool = True,
        filter_spec: dict[str, Any] | None = None,
        rescore: bool = True,
    ) -> list[SearchHit]:
        body: dict[str, Any] = {
            "query": list(vector),
            "limit": limit,
            "with_vector": with_vector,
            "with_payload": True,
            "params": {"hnsw_ef": 128},
        }
        if rescore:
            body["params"]["quantization"] = {"rescore": True, "oversampling": 2.0}
        if filter_spec is not None:
            body["filter"] = filter_spec

        resp = self._http.request("POST", f"/collections/{name}/points/query", body)
        points = resp.get("result", {}).get("points", [])
        return [
            SearchHit(
                id=int(p["id"]),
                score=float(p["score"]),
                vector=list(p["vector"]) if with_vector and "vector" in p else None,
                payload=dict(p.get("payload") or {}),
            )
            for p in points
        ]

    def get_point_vector(self, name: str, point_id: int) -> list[float]:
        resp = self._http.request("GET", f"/collections/{name}/points/{point_id}")
        return list(resp["result"]["vector"])

    def scroll_vectors(self, name: str, limit: int) -> list[SearchHit]:
        resp = self._http.request(
            "POST",
            f"/collections/{name}/points/scroll",
            {"limit": limit, "with_vector": True, "with_payload": True},
        )
        points = resp.get("result", {}).get("points", [])
        return [
            SearchHit(
                id=int(p["id"]),
                score=1.0,
                vector=list(p["vector"]),
                payload=dict(p.get("payload") or {}),
            )
            for p in points
        ]

    def create_snapshot(self, name: str) -> dict[str, Any]:
        resp = self._http.request("POST", f"/collections/{name}/snapshots")
        return dict(resp.get("result") or {})

    def collection_info(self, name: str) -> dict[str, Any]:
        return dict(self._http.request("GET", f"/collections/{name}")["result"])

    def close(self) -> None:
        self._http.close()
        self._grpc.close()
