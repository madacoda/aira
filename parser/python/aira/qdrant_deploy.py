"""Self-hosted Qdrant lifecycle manager (Docker named volume primary, native qdrant.exe fallback)."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

from aira.config import QdrantConfig, WorkspacePaths

DEFAULT_QDRANT_WINDOWS_VERSION = "v1.20.4"


def _windows_release_url(version: str) -> str:
    clean = version.strip() or DEFAULT_QDRANT_WINDOWS_VERSION
    return f"https://github.com/qdrant/qdrant/releases/download/{clean}/qdrant-x86_64-pc-windows-msvc.zip"


def health_check(cfg: QdrantConfig | None = None, timeout_s: float = 2.0) -> bool:
    url = (cfg or QdrantConfig()).http_url
    try:
        with urllib.request.urlopen(f"{url}/healthz", timeout=timeout_s) as resp:
            return resp.status == 200
    except Exception:
        return False


def get_version_info(cfg: QdrantConfig | None = None) -> dict[str, object]:
    qc = cfg or QdrantConfig()
    headers = {"api-key": qc.api_key} if qc.api_key else {}
    req = urllib.request.Request(f"{qc.http_url}/", headers=headers)
    with urllib.request.urlopen(req, timeout=5.0) as resp:
        return json.loads(resp.read().decode("utf-8"))


def dashboard_check(cfg: QdrantConfig | None = None, timeout_s: float = 3.0) -> bool:
    qc = cfg or QdrantConfig()
    try:
        with urllib.request.urlopen(f"{qc.http_url}/dashboard", timeout=timeout_s) as resp:
            return resp.status == 200
    except Exception:
        return False


def docker_daemon_running() -> bool:
    if shutil.which("docker") is None:
        return False
    proc = subprocess.run(
        ["docker", "info", "--format", "{{.ServerVersion}}"],
        capture_output=True,
        text=True,
        timeout=8,
        check=False,
    )
    return proc.returncode == 0 and bool(proc.stdout.strip())


def _wait_for_health(cfg: QdrantConfig, timeout_s: float = 45.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if health_check(cfg, timeout_s=2.0):
            return True
        time.sleep(0.5)
    return False


def _verify_file_sha256(path: Path, expected_sha256: str) -> None:
    expected = expected_sha256.strip().lower()
    if not expected:
        return
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    actual = digest.hexdigest().lower()
    if actual != expected:
        raise RuntimeError(f"SHA-256 mismatch for {path.name}: expected {expected}, got {actual}")


def _extract_qdrant_binary(archive_path: Path, bin_dir: Path) -> Path:
    bin_dir.mkdir(parents=True, exist_ok=True)
    exe_path = bin_dir / "qdrant.exe"
    target_member: zipfile.ZipInfo | None = None

    with zipfile.ZipFile(archive_path, "r") as zf:
        for info in zf.infolist():
            norm = info.filename.replace("\\", "/")
            posix = PurePosixPath(norm)
            if (
                norm.startswith("/")
                or (len(norm) >= 2 and norm[1] == ":")
                or ".." in posix.parts
            ):
                raise RuntimeError(f"Rejected unsafe archive entry path: {info.filename}")
            if not info.is_dir() and posix.name.lower() == "qdrant.exe":
                if target_member is not None:
                    raise RuntimeError("Archive contains multiple qdrant.exe entries")
                target_member = info

        if target_member is None:
            raise RuntimeError(f"Expected qdrant.exe inside {archive_path.name}")

        fd, tmp_name = tempfile.mkstemp(prefix="qdrant-", suffix=".exe", dir=str(bin_dir))
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            with zf.open(target_member, "r") as src, tmp_path.open("wb") as dst:
                shutil.copyfileobj(src, dst, length=1024 * 1024)
            tmp_path.replace(exe_path)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise

    return exe_path


def _download_native_qdrant(bin_dir: Path) -> Path:
    exe_path = bin_dir / "qdrant.exe"
    if exe_path.exists():
        return exe_path

    bin_dir.mkdir(parents=True, exist_ok=True)
    archive_path = bin_dir / "qdrant-windows.zip"
    version = os.environ.get("QDRANT_WINDOWS_VERSION", DEFAULT_QDRANT_WINDOWS_VERSION)
    release_url = _windows_release_url(version)
    print(f"[qdrant] Downloading native Windows binary ({version}) from {release_url} ...")
    try:
        urllib.request.urlretrieve(release_url, archive_path)
        expected_sha = os.environ.get("QDRANT_WINDOWS_ZIP_SHA256", "")
        if expected_sha.strip():
            _verify_file_sha256(archive_path, expected_sha)
        return _extract_qdrant_binary(archive_path, bin_dir)
    finally:
        archive_path.unlink(missing_ok=True)


# ponytail: native qdrant.exe fallback for Windows dev when Docker daemon is stopped; use Linux containers/K8s in production.
def _start_native_qdrant(paths: WorkspacePaths, cfg: QdrantConfig) -> str:
    exe_path = _download_native_qdrant(paths.qdrant_bin_dir)
    config_path = paths.infra_dir / "qdrant_config.yaml"
    (paths.qdrant_data_dir / "storage").mkdir(parents=True, exist_ok=True)
    (paths.qdrant_data_dir / "snapshots").mkdir(parents=True, exist_ok=True)
    log_path = paths.qdrant_data_dir / "qdrant.log"
    pid_path = paths.qdrant_data_dir / "qdrant.pid"

    creationflags = (
        (subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)
        if os.name == "nt"
        else 0
    )
    with log_path.open("ab") as log_file:
        proc = subprocess.Popen(
            [str(exe_path), "--config-path", str(config_path)],
            cwd=str(paths.root),
            stdout=log_file,
            stderr=subprocess.STDOUT,
            creationflags=creationflags,
            close_fds=True,
        )
    pid_path.write_text(str(proc.pid), encoding="utf-8")
    if not _wait_for_health(cfg, timeout_s=45.0):
        raise RuntimeError(f"Native qdrant.exe (pid={proc.pid}) failed healthcheck. See {log_path}")
    return f"native_windows_binary (pid={proc.pid})"


def ensure_qdrant_running(
    paths: WorkspacePaths | None = None,
    cfg: QdrantConfig | None = None,
) -> str:
    """Ensure self-hosted Qdrant is running locally; returns deployment mode string."""
    wp = paths or WorkspacePaths.discover()
    qc = cfg or QdrantConfig()
    if qc.host not in ("127.0.0.1", "localhost"):
        if not _wait_for_health(qc, timeout_s=30.0):
            raise RuntimeError(f"Remote Qdrant service at {qc.http_url} did not pass /healthz in 30s")
        return "docker_network_service"

    if health_check(qc):
        return "already_running"

    if docker_daemon_running():
        compose_file = wp.infra_dir / "docker-compose.yml"
        print("[qdrant] Docker daemon detected; starting Qdrant via Compose named volume ...")
        subprocess.run(
            ["docker", "compose", "-f", str(compose_file), "up", "-d"],
            cwd=str(wp.root),
            check=True,
        )
        if not _wait_for_health(qc, timeout_s=60.0):
            raise RuntimeError("Qdrant Docker container did not pass /healthz in 60s")
        return "docker_compose_named_volume"

    print("[qdrant] Docker daemon is stopped; using official native Windows qdrant.exe fallback ...")
    return _start_native_qdrant(wp, qc)


def stop_qdrant(paths: WorkspacePaths | None = None) -> str:
    wp = paths or WorkspacePaths.discover()
    pid_path = wp.qdrant_data_dir / "qdrant.pid"
    if pid_path.exists():
        pid = int(pid_path.read_text(encoding="utf-8").strip())
        if os.name == "nt":
            proc = subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True, check=False)
            killed = proc.returncode == 0
        else:
            try:
                os.kill(pid, 15)
                killed = True
            except ProcessLookupError:
                killed = False
        pid_path.unlink(missing_ok=True)
        if killed:
            return f"stopped_native_pid_{pid}"

    if docker_daemon_running():
        compose_file = wp.infra_dir / "docker-compose.yml"
        subprocess.run(
            ["docker", "compose", "-f", str(compose_file), "down"],
            cwd=str(wp.root),
            check=False,
        )
        return "stopped_docker_compose"
    return "not_running"
