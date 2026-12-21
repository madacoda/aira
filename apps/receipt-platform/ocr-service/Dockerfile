FROM python:3.12-slim

ENV OMP_NUM_THREADS=2 \
    OPENBLAS_NUM_THREADS=1 \
    MALLOC_ARENA_MAX=2 \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    OCR_PORT=8001

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      libgomp1 \
      libglib2.0-0 \
      curl \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY cleanse.py engine_loader.py warmup.py server.py /app/

# Pre-download PP-OCRv5 Latin ONNX weights into the image so runtime needs zero network access
RUN python /app/warmup.py \
    && groupadd --system --gid 1001 ocrgroup \
    && useradd --system --uid 1001 --gid ocrgroup ocruser \
    && chmod -R a+rX /app /usr/local/lib/python3.12/site-packages/rapidocr* \
    && mkdir -p /home/ocruser \
    && chown -R ocruser:ocrgroup /home/ocruser

USER ocruser
EXPOSE 8001

HEALTHCHECK --interval=20s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8001/health || exit 1

CMD ["python", "/app/server.py"]
