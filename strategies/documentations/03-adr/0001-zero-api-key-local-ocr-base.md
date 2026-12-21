# ADR 0001: Zero-API-Key Local OCR Base Stack

- **Status:** Accepted
- **Date:** 2026-12-20

## Context
Cloud VLMs (e.g., Gemini 2.5 Flash, GPT-4o) offer high accuracy on receipts but introduce recurring API cost, external data egress of personal spending history, rate limits, and hard startup failures when no API key is configured. Meanwhile, bare Tesseract struggles on tilted, shadowed, multi-column, and dark-mode Indonesian delivery receipts.

## Decision
Use a **100% local, zero-API-key stack** as the mandatory default (`CV_PROVIDER=auto`):
1. Python `3.12-slim` sidecar (`aira-receipt-ocr`) running OpenCV adaptive cleansing (`cleanse.py`) + 90°/270°/180° physical orientation recovery (`server.py`) + RapidOCR PP-OCRv5 Latin ONNX (weights pre-warmed at image build time).
2. TypeScript 2D spatial clustering (`spatial-layout.ts`), Indonesian/US receipt domain bank (`id-receipt-bank.ts`), 3-zone structural parser (`local-ocr.ts`), and 6-equation reconciliation (`reconcile.ts`).
3. Automatic fallback to in-container Tesseract `eng+ind` if the sidecar is unavailable.
4. Cloud VLMs (`gemini`, `openai`) and host Ollama (`ollama`) remain strictly **explicit opt-in** via `.env`.

## Consequences
- **Positive:** Zero per-receipt cost, zero data egress, offline reproducibility, deterministic unit tests, and strong baseline accuracy (`~1.5s–3.5s` per receipt).
- **Negative / Trade-off:** Heavily blurred/cropped receipts or unusual layouts require HITL confirmation (mitigated by the Deep Result Reviewer's 1-click fix chips). Adding a new language/country requires extending the domain bank rather than changing a prompt.
