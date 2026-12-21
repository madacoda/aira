"""Minimal stdlib HTTP server wrapping adaptive OpenCV cleansing + RapidOCR PP-OCRv5 ONNX."""

from __future__ import annotations

import base64
import gc
import json
import logging
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

import cv2
import numpy as np

from cleanse import cleanse_receipt
from engine_loader import load_ocr_engine

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("aira-ocr")

MAX_BODY_BYTES = 16 * 1024 * 1024
GC_EVERY = 25

_engine: Any = None
_engine_label: str = "uninitialized"
_engine_lock = threading.Lock()
_call_counter = 0


def _get_engine() -> tuple[Any, str]:
    global _engine, _engine_label
    if _engine is None:
        with _engine_lock:
            if _engine is None:
                _engine, _engine_label = load_ocr_engine()
    return _engine, _engine_label


def _unpack_ocr_output(raw: Any) -> list[dict[str, Any]]:
    """Defensively unpack RapidOCR v3 RapidOCROutput or legacy (list, elapse) tuples."""
    boxes_out: list[dict[str, Any]] = []
    if raw is None:
        return boxes_out

    if hasattr(raw, "boxes") and hasattr(raw, "txts") and hasattr(raw, "scores"):
        boxes = raw.boxes
        txts = raw.txts
        scores = raw.scores
        if boxes is None or txts is None or scores is None:
            return boxes_out
        for box, text, score in zip(boxes, txts, scores):
            box_pts = [[round(float(p[0]), 1), round(float(p[1]), 1)] for p in box]
            boxes_out.append({"box": box_pts, "text": str(text).strip(), "score": round(float(score), 4)})
        return boxes_out

    items = raw[0] if isinstance(raw, tuple) else raw
    if not items:
        return boxes_out
    for entry in items:
        if not entry or len(entry) < 3:
            continue
        box, text, score = entry[0], entry[1], entry[2]
        box_pts = [[round(float(p[0]), 1), round(float(p[1]), 1)] for p in box]
        boxes_out.append({"box": box_pts, "text": str(text).strip(), "score": round(float(score), 4)})
    return boxes_out


FOOTER_KEYWORDS = (
    "terima kasih",
    "terimakasih",
    "thank you",
    "kembalian",
    "powered by",
    "semoga anda kembali",
    "please come again",
)


def _run_ocr_once(img_bgr: np.ndarray) -> list[dict[str, Any]]:
    global _call_counter
    engine, _ = _get_engine()
    with _engine_lock:
        raw_out = engine(img_bgr)
        _call_counter += 1
        if _call_counter % GC_EVERY == 0:
            gc.collect()
    return _unpack_ocr_output(raw_out)


def _box_dims(entry: dict[str, Any]) -> tuple[float, float, float]:
    pts = entry["box"]
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    bw = max(1.0, max(xs) - min(xs))
    bh = max(1.0, max(ys) - min(ys))
    return bw, bh, (min(ys) + max(ys)) / 2.0


def _horiz_score(boxes: list[dict[str, Any]]) -> float:
    total = 0.0
    for b in boxes:
        bw, bh, _ = _box_dims(b)
        if bw >= bh * 0.8:
            total += len(b["text"]) * b["score"]
    return total


def _has_footer_in_range(boxes: list[dict[str, Any]], y_lo: float, y_hi: float) -> bool:
    for b in boxes:
        _, _, yc = _box_dims(b)
        if y_lo <= yc <= y_hi:
            low = b["text"].lower()
            if any(k in low for k in FOOTER_KEYWORDS):
                return True
    return False


def _recover_physical_orientation(
    cleansed: np.ndarray,
    boxes: list[dict[str, Any]],
) -> tuple[np.ndarray, list[dict[str, Any]], int]:
    """Detect and correct 90/270 sideways and 180 upside-down physical receipt photos."""
    best_img, best_boxes, rot_deg = cleansed, boxes, 0

    vertical_count = sum(1 for b in boxes if _box_dims(b)[1] > _box_dims(b)[0] * 1.4)
    vertical_ratio = vertical_count / len(boxes) if boxes else 0.0
    if len(boxes) < 3 or (len(boxes) >= 4 and vertical_ratio >= 0.55):
        base_score = _horiz_score(boxes)
        best_score = base_score
        for deg, code in ((90, cv2.ROTATE_90_CLOCKWISE), (270, cv2.ROTATE_90_COUNTERCLOCKWISE)):
            cand_img = cv2.rotate(cleansed, code)
            cand_boxes = _run_ocr_once(cand_img)
            cand_score = _horiz_score(cand_boxes)
            improved = cand_score >= max(base_score * 1.15, 1.0) if len(boxes) >= 3 else len(cand_boxes) >= 4
            if improved and cand_score > best_score:
                best_img, best_boxes, rot_deg, best_score = cand_img, cand_boxes, deg, cand_score

    h = float(best_img.shape[0])
    if _has_footer_in_range(best_boxes, 0.0, h * 0.35) and not _has_footer_in_range(best_boxes, h * 0.65, h):
        inv_img = cv2.rotate(best_img, cv2.ROTATE_180)
        inv_boxes = _run_ocr_once(inv_img)
        if _has_footer_in_range(inv_boxes, float(inv_img.shape[0]) * 0.50, float(inv_img.shape[0])):
            best_img, best_boxes = inv_img, inv_boxes
            rot_deg = (rot_deg + 180) % 360

    return best_img, best_boxes, rot_deg


class OcrRequestHandler(BaseHTTPRequestHandler):
    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        logger.info("%s - %s", self.address_string(), format % args)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            _, label = _get_engine()
            self._send_json(200, {"status": "ok", "engine": label, "models_loaded": True})
            return
        self._send_json(404, {"error": "Not found"})

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path != "/ocr":
            self._send_json(404, {"error": "Not found"})
            return

        try:
            content_len = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            self._send_json(400, {"error": "Invalid Content-Length header"})
            return
        if content_len <= 0 or content_len > MAX_BODY_BYTES:
            self._send_json(413 if content_len > MAX_BODY_BYTES else 400, {"error": "Invalid payload size"})
            return

        raw_body = self.rfile.read(content_len)
        content_type = (self.headers.get("Content-Type") or "").lower()
        qs = parse_qs(parsed.query)
        enhance = False
        is_digital_hint: bool | None = None
        img_bytes = b""

        if "application/json" in content_type:
            try:
                data = json.loads(raw_body.decode("utf-8"))
                img_bytes = base64.b64decode(data["image_base64"])
                enhance = bool(data.get("enhance", False))
                hint = data.get("is_digital_screenshot")
                is_digital_hint = bool(hint) if hint is not None else None
            except Exception as err:  # noqa: BLE001
                self._send_json(400, {"error": f"Invalid JSON request: {err}"})
                return
        else:
            img_bytes = raw_body
            enhance = qs.get("enhance", ["0"])[0] in ("1", "true", "yes")
            if "digital" in qs:
                is_digital_hint = qs["digital"][0] in ("1", "true", "yes")

        arr = np.frombuffer(img_bytes, dtype=np.uint8)
        img_bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if img_bgr is None:
            self._send_json(400, {"error": "Failed to decode image bytes"})
            return

        t0 = time.perf_counter()
        cleansed, cleanse_meta = cleanse_receipt(img_bgr, is_digital_hint=is_digital_hint, enhance=enhance)
        boxes = _run_ocr_once(cleansed)
        rot_deg = 0
        if cleanse_meta.get("mode") == "physical":
            cleansed, boxes, rot_deg = _recover_physical_orientation(cleansed, boxes)
        cleanse_meta["orientation_rotated_deg"] = rot_deg
        h, w = cleansed.shape[:2]
        latency_ms = int((time.perf_counter() - t0) * 1000)

        _, label = _get_engine()
        self._send_json(
            200,
            {
                "engine": label,
                "width": w,
                "height": h,
                "latency_ms": latency_ms,
                "cleansing": cleanse_meta,
                "boxes": boxes,
            },
        )


def main() -> None:
    port = int(os.environ.get("OCR_PORT", "8001"))
    _, label = _get_engine()
    server = ThreadingHTTPServer(("0.0.0.0", port), OcrRequestHandler)
    logger.info("Starting aira-ocr server on 0.0.0.0:%d (engine=%s)", port, label)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
