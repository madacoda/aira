"""Unit tests for the RapidOCR HTTP sidecar unpacking, geometry scoring, and server guards."""

from __future__ import annotations

import importlib
import sys
import types
import unittest
from pathlib import Path

OCR_DIR = Path(__file__).resolve().parent
if str(OCR_DIR) not in sys.path:
    sys.path.insert(0, str(OCR_DIR))


def _ensure_cv2_stub() -> bool:
    """Stub cv2 and numpy only when OpenCV is absent on the host runner."""
    try:
        import cv2  # noqa: F401
        return True
    except ImportError:
        sys.modules["cv2"] = types.ModuleType("cv2")
        if "numpy" not in sys.modules:
            sys.modules["numpy"] = types.ModuleType("numpy")
        return False


HAS_REAL_CV2 = _ensure_cv2_stub()
if "rapidocr" not in sys.modules:
    stub_loader = types.ModuleType("engine_loader")
    stub_loader.load_ocr_engine = lambda: (lambda _img: None, "stub-engine")  # type: ignore[attr-defined]
    sys.modules["engine_loader"] = stub_loader

server = importlib.import_module("server")


class TestOcrServiceHelpers(unittest.TestCase):
    def test_unpack_ocr_output_v3_and_legacy_tuples(self) -> None:
        v3 = types.SimpleNamespace(
            boxes=[[[10, 20], [110, 20], [110, 40], [10, 40]]],
            txts=["  Kopi Susu  "],
            scores=[0.96234],
        )
        out_v3 = server._unpack_ocr_output(v3)
        self.assertEqual(len(out_v3), 1)
        self.assertEqual(out_v3[0]["text"], "Kopi Susu")
        self.assertEqual(out_v3[0]["score"], 0.9623)

        legacy = ([[[[0, 0], [50, 0], [50, 10], [0, 10]], " Total ", 0.88]], [0.1])
        out_legacy = server._unpack_ocr_output(legacy)
        self.assertEqual(len(out_legacy), 1)
        self.assertEqual(out_legacy[0]["text"], "Total")

        self.assertEqual(server._unpack_ocr_output(None), [])

    def test_geometry_scoring_and_footer_detection(self) -> None:
        boxes = [
            {"box": [[0, 10], [120, 10], [120, 30], [0, 30]], "text": "Nasi Goreng", "score": 0.95},
            {"box": [[0, 800], [140, 800], [140, 825], [0, 825]], "text": "Terima Kasih", "score": 0.92},
        ]
        bw, bh, yc = server._box_dims(boxes[0])
        self.assertEqual((bw, bh, yc), (120.0, 20.0, 20.0))
        self.assertGreater(server._horiz_score(boxes), 15.0)
        self.assertTrue(server._has_footer_in_range(boxes, 700.0, 900.0))
        self.assertFalse(server._has_footer_in_range(boxes, 0.0, 300.0))

    @unittest.skipUnless(HAS_REAL_CV2, "OpenCV not installed on host interpreter")
    def test_cleanse_digital_and_physical_images(self) -> None:
        import numpy as np
        from cleanse import cleanse_receipt

        white_img = np.full((300, 200, 3), 255, dtype=np.uint8)
        out_img, meta = cleanse_receipt(white_img, is_digital_hint=True, enhance=False)
        self.assertEqual(meta["mode"], "digital")
        self.assertFalse(meta["was_inverted"])
        self.assertEqual(out_img.shape[:2], (1800, 1200))

        dark_img = np.full((1200, 1000, 3), 20, dtype=np.uint8)
        dark_out, dark_meta = cleanse_receipt(dark_img, is_digital_hint=True, enhance=False)
        self.assertTrue(dark_meta["was_inverted"])
        self.assertEqual(dark_out.shape[:2], (1200, 1000))

        phys_img = np.full((1400, 1100, 3), 210, dtype=np.uint8)
        phys_out, phys_meta = cleanse_receipt(phys_img, is_digital_hint=False, enhance=True)
        self.assertEqual(phys_meta["mode"], "physical")
        self.assertTrue(phys_meta["illumination_leveled"])
        self.assertEqual(phys_out.shape[:2], (1400, 1100))


if __name__ == "__main__":
    unittest.main()
