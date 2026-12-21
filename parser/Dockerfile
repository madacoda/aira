# syntax=docker/dockerfile:1

FROM rust:1-slim-bookworm AS builder
COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv

ENV UV_PYTHON_INSTALL_DIR=/opt/python \
    UV_LINK_MODE=copy

WORKDIR /app
RUN uv python install 3.11

COPY Cargo.toml Cargo.lock pyproject.toml uv.lock ./
COPY src ./src
COPY python ./python

# Compiles release Linux _aira_core.so via maturin/PyO3 with zero math crates.
# Strip unused base-interpreter setuptools/pip from /opt/python (avoids Trivy CVE-2025-47273).
RUN uv sync --python 3.11 --frozen --no-dev --no-editable \
    && rm -rf /opt/python/*/lib/python*/site-packages/setuptools* \
              /opt/python/*/lib/python*/site-packages/pip* \
              /opt/python/*/lib/python*/ensurepip/_bundled

FROM debian:bookworm-slim AS runtime
ARG APT_REFRESH=local
RUN echo "apt refresh: $APT_REFRESH" && apt-get update && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV PATH="/app/.venv/bin:$PATH" \
    HOME="/home/aira" \
    AIRA_WORKSPACE_ROOT="/app" \
    HF_HUB_DISABLE_SYMLINKS_WARNING=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app
RUN groupadd --system --gid 1001 aira \
    && useradd --system --uid 1001 --gid aira --create-home --home-dir /home/aira aira \
    && mkdir -p /app/.tmp /app/reports /home/aira/.cache/huggingface \
    && chown -R aira:aira /app /home/aira

COPY --from=builder /opt/python /opt/python
COPY --from=builder --chown=aira:aira /app/.venv /app/.venv

USER aira
ENTRYPOINT ["aira"]
