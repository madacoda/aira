"""Resilient RapidOCR loader targeting PP-OCRv5 Latin/English ONNX on CPU."""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger("aira-ocr")


def load_ocr_engine() -> tuple[Any, str]:
    """Initialize RapidOCR PP-OCRv5 Latin ONNX engine with graceful version fallbacks."""
    try:
        from rapidocr import EngineType, LangDet, LangRec, ModelType, OCRVersion, RapidOCR

        det_lang = getattr(LangDet, "MULTI", getattr(LangDet, "CH"))
        attempts: list[tuple[str, dict[str, Any]]] = [
            (
                "rapidocr-ppocrv5-latin",
                {
                    "Global.use_cls": True,
                    "Global.text_score": 0.45,
                    "Det.engine_type": EngineType.ONNXRUNTIME,
                    "Det.ocr_version": OCRVersion.PPOCRV5,
                    "Det.model_type": ModelType.MOBILE,
                    "Det.lang_type": det_lang,
                    "Rec.engine_type": EngineType.ONNXRUNTIME,
                    "Rec.ocr_version": OCRVersion.PPOCRV5,
                    "Rec.model_type": ModelType.MOBILE,
                    "Rec.lang_type": LangRec.LATIN,
                    "EngineConfig.onnxruntime.intra_op_num_threads": 2,
                    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
                },
            ),
            (
                "rapidocr-ppocrv5-latin-str",
                {
                    "Global.use_cls": True,
                    "Global.text_score": 0.45,
                    "Det.engine_type": EngineType.ONNXRUNTIME,
                    "Det.ocr_version": OCRVersion.PPOCRV5,
                    "Det.model_type": ModelType.MOBILE,
                    "Det.lang_type": det_lang,
                    "Rec.engine_type": EngineType.ONNXRUNTIME,
                    "Rec.ocr_version": OCRVersion.PPOCRV5,
                    "Rec.model_type": ModelType.MOBILE,
                    "Rec.lang_type": "latin",
                    "EngineConfig.onnxruntime.intra_op_num_threads": 2,
                    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
                },
            ),
            (
                "rapidocr-ppocrv5-en",
                {
                    "Global.use_cls": True,
                    "Global.text_score": 0.45,
                    "Det.engine_type": EngineType.ONNXRUNTIME,
                    "Det.ocr_version": OCRVersion.PPOCRV5,
                    "Det.model_type": ModelType.MOBILE,
                    "Rec.engine_type": EngineType.ONNXRUNTIME,
                    "Rec.ocr_version": OCRVersion.PPOCRV5,
                    "Rec.model_type": ModelType.MOBILE,
                    "Rec.lang_type": LangRec.EN,
                    "EngineConfig.onnxruntime.intra_op_num_threads": 2,
                    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
                },
            ),
            (
                "rapidocr-default",
                {
                    "Global.use_cls": True,
                    "EngineConfig.onnxruntime.intra_op_num_threads": 2,
                    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
                },
            ),
        ]

        last_err: Exception | None = None
        for label, params in attempts:
            try:
                engine = RapidOCR(params=params)
                logger.info("Initialized OCR engine: %s", label)
                return engine, label
            except Exception as err:  # noqa: BLE001
                last_err = err
                logger.warning("Engine attempt %s failed: %s", label, err)

        if last_err is not None:
            raise last_err
    except ImportError:
        from rapidocr_onnxruntime import RapidOCR  # type: ignore[import-not-found]

        engine = RapidOCR()
        logger.info("Initialized legacy rapidocr-onnxruntime engine")
        return engine, "rapidocr-onnxruntime"

    raise RuntimeError("Failed to initialize any RapidOCR engine")
