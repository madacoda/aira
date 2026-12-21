"""Pre-download and verify PP-OCRv5 ONNX weights during docker build."""

from __future__ import annotations

import logging
import cv2
import numpy as np

from engine_loader import load_ocr_engine

logging.basicConfig(level=logging.INFO)


def main() -> None:
    engine, label = load_ocr_engine()
    # Draw real high-contrast text so RapidOCR downloads and executes det + cls + rec + Latin dict at build time
    dummy = np.full((120, 480, 3), 255, dtype=np.uint8)
    cv2.putText(dummy, "KOPI KENANGAN", (20, 50), cv2.FONT_HERSHEY_SIMPLEX, 1.1, (0, 0, 0), 2, cv2.LINE_AA)
    cv2.putText(dummy, "TOTAL Rp 25.000", (20, 95), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (0, 0, 0), 2, cv2.LINE_AA)
    res = engine(dummy)
    print(f"WARMUP_OK engine={label} res_type={type(res).__name__}")


if __name__ == "__main__":
    main()
