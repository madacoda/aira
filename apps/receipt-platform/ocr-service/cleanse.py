"""Adaptive receipt image cleansing split by source modality (digital vs physical)."""

from __future__ import annotations

import math
from typing import Any

import cv2
import numpy as np


def _detect_is_digital(img_bgr: np.ndarray) -> bool:
    """Detect digital app/email screenshots via uniform borders and histogram peak concentration."""
    h, w = img_bgr.shape[:2]
    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
    strip = max(4, min(10, min(h, w) // 40))

    top_std = float(np.std(gray[:strip, :]))
    bot_std = float(np.std(gray[h - strip :, :]))
    left_std = float(np.std(gray[:, :strip]))
    right_std = float(np.std(gray[:, w - strip :]))
    uniform_borders = sum(1 for s in (top_std, bot_std, left_std, right_std) if s < 14.0)

    hist = cv2.calcHist([gray], [0], None, [256], [0, 256]).ravel()
    total = float(gray.size) if gray.size else 1.0
    top_5_share = float(np.sort(hist)[-5:].sum()) / total
    return (uniform_borders >= 3 and top_5_share >= 0.45) or top_5_share >= 0.68


def _order_quad_points(pts: np.ndarray) -> np.ndarray:
    """Order 4 points as (top-left, top-right, bottom-right, bottom-left)."""
    rect = np.zeros((4, 2), dtype=np.float32)
    s = pts.sum(axis=1)
    rect[0] = pts[np.argmin(s)]
    rect[2] = pts[np.argmax(s)]
    diff = np.diff(pts, axis=1)
    rect[1] = pts[np.argmin(diff)]
    rect[3] = pts[np.argmax(diff)]
    return rect


def _try_perspective_warp(img_bgr: np.ndarray) -> tuple[np.ndarray, bool]:
    """Detect 4-corner receipt paper contour and apply homography warp if clean quad is found."""
    h, w = img_bgr.shape[:2]
    max_dim = max(h, w)
    scale = 1.0
    if max_dim > 600:
        scale = 600.0 / max_dim
        small = cv2.resize(img_bgr, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)
    else:
        small = img_bgr

    sh, sw = small.shape[:2]
    img_area = float(sh * sw)
    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
    blur = cv2.GaussianBlur(gray, (5, 5), 0)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (15, 15))
    closed = cv2.morphologyEx(blur, cv2.MORPH_CLOSE, kernel, iterations=2)
    edges = cv2.Canny(closed, 50, 150)
    edges = cv2.dilate(edges, np.ones((3, 3), np.uint8), iterations=1)

    contours, _ = cv2.findContours(edges, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return img_bgr, False

    contours = sorted(contours, key=cv2.contourArea, reverse=True)[:5]
    for cnt in contours:
        area = cv2.contourArea(cnt)
        ratio = area / img_area
        if ratio < 0.20 or ratio > 0.92:
            continue
        peri = cv2.arcLength(cnt, True)
        approx = cv2.approxPolyDP(cnt, 0.02 * peri, True)
        if len(approx) != 4 or not cv2.isContourConvex(approx):
            continue

        quad = _order_quad_points(approx.reshape(4, 2).astype(np.float32) / scale)
        tl, tr, br, bl = quad
        width_top = float(np.linalg.norm(tr - tl))
        width_bot = float(np.linalg.norm(br - bl))
        dst_w = int(max(width_top, width_bot))
        height_right = float(np.linalg.norm(tr - br))
        height_left = float(np.linalg.norm(tl - bl))
        dst_h = int(max(height_right, height_left))

        if dst_w < 200 or dst_h < 200:
            continue
        aspect = dst_w / float(dst_h)
        if aspect < 0.20 or aspect > 2.5:
            continue

        dst = np.array([[0, 0], [dst_w - 1, 0], [dst_w - 1, dst_h - 1], [0, dst_h - 1]], dtype=np.float32)
        matrix = cv2.getPerspectiveTransform(quad, dst)
        warped = cv2.warpPerspective(
            img_bgr,
            matrix,
            (dst_w, dst_h),
            flags=cv2.INTER_CUBIC,
            borderMode=cv2.BORDER_CONSTANT,
            borderValue=(255, 255, 255),
        )
        return warped, True

    return img_bgr, False


def _try_deskew(img_bgr: np.ndarray) -> tuple[np.ndarray, float]:
    """Rotate slightly tilted physical receipts based on median near-horizontal text line angle."""
    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
    h, w = gray.shape[:2]
    scale = min(1.0, 900.0 / max(h, w))
    small = cv2.resize(gray, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA) if scale < 1.0 else gray
    edges = cv2.Canny(small, 50, 150, apertureSize=3)
    min_len = max(40, small.shape[1] // 8)
    lines = cv2.HoughLinesP(edges, 1, np.pi / 180.0, threshold=80, minLineLength=min_len, maxLineGap=10)
    if lines is None:
        return img_bgr, 0.0

    angles: list[float] = []
    for entry in lines:
        x1, y1, x2, y2 = entry[0]
        dx = x2 - x1
        dy = y2 - y1
        if dx == 0:
            continue
        deg = math.degrees(math.atan2(dy, dx))
        if -15.0 <= deg <= 15.0:
            angles.append(deg)

    if len(angles) < 5:
        return img_bgr, 0.0

    median_deg = float(np.median(angles))
    if abs(median_deg) < 1.5 or abs(median_deg) > 15.0:
        return img_bgr, 0.0

    center = (w / 2.0, h / 2.0)
    mat = cv2.getRotationMatrix2D(center, median_deg, 1.0)
    cos = abs(mat[0, 0])
    sin = abs(mat[0, 1])
    new_w = int((h * sin) + (w * cos))
    new_h = int((h * cos) + (w * sin))
    mat[0, 2] += (new_w / 2.0) - center[0]
    mat[1, 2] += (new_h / 2.0) - center[1]
    rotated = cv2.warpAffine(
        img_bgr,
        mat,
        (new_w, new_h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(255, 255, 255),
    )
    return rotated, round(median_deg, 2)


def _resize_digital(img_bgr: np.ndarray) -> np.ndarray:
    h, w = img_bgr.shape[:2]
    is_tall = h / max(1.0, float(w)) > 2.2
    if w < 900:
        target_w = 1200
        scale = target_w / float(w)
        new_h = min(3200 if is_tall else 2800, int(h * scale))
        scale = min(scale, new_h / float(h))
        return cv2.resize(img_bgr, (max(1, int(w * scale)), max(1, int(h * scale))), interpolation=cv2.INTER_CUBIC)

    max_cap = 3200 if is_tall else 2800
    if max(h, w) > max_cap:
        scale = max_cap / float(max(h, w))
        new_w = max(1, int(w * scale))
        if is_tall and new_w < 1000 and w >= 1000:
            scale = 1000.0 / float(w)
            new_h = min(3600, int(h * scale))
            return cv2.resize(img_bgr, (1000, new_h), interpolation=cv2.INTER_AREA)
        return cv2.resize(img_bgr, (new_w, max(1, int(h * scale))), interpolation=cv2.INTER_AREA)
    return img_bgr


def _resize_physical(img_bgr: np.ndarray) -> np.ndarray:
    h, w = img_bgr.shape[:2]
    target_w = w
    if w < 1000:
        target_w = 1200
    elif w > 1800:
        target_w = 1800
    scale = target_w / float(max(1, w))
    new_h = int(h * scale)
    if new_h > 3200:
        scale = 3200.0 / float(max(1, h))
        target_w = max(1, int(w * scale))
        new_h = 3200
    if target_w == w and new_h == h:
        return img_bgr
    interp = cv2.INTER_CUBIC if scale > 1.0 else cv2.INTER_AREA
    return cv2.resize(img_bgr, (target_w, new_h), interpolation=interp)


def _apply_lab_shadow_leveling(img_bgr: np.ndarray, morph: bool) -> np.ndarray:
    lab = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2LAB)
    l_ch, a_ch, b_ch = cv2.split(lab)
    w = l_ch.shape[1]
    if morph:
        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (51, 51))
        bg = cv2.morphologyEx(l_ch, cv2.MORPH_CLOSE, k)
        bg = cv2.GaussianBlur(bg, (0, 0), sigmaX=max(15, w // 45))
    else:
        bg = cv2.GaussianBlur(l_ch, (0, 0), sigmaX=max(25, w // 25))
    bg_safe = np.maximum(bg.astype(np.float32), 1.0)
    l_norm = np.clip((l_ch.astype(np.float32) / bg_safe) * 240.0, 0, 255).astype(np.uint8)
    if morph:
        clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(8, 8))
        l_norm = clahe.apply(l_norm)
    merged = cv2.merge((l_norm, a_ch, b_ch))
    return cv2.cvtColor(merged, cv2.COLOR_LAB2BGR)


def cleanse_receipt(
    img_bgr: np.ndarray,
    is_digital_hint: bool | None = None,
    enhance: bool = False,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Cleanse a receipt image while preserving crisp digital UI fonts and rectifying physical photos."""
    is_digital = _detect_is_digital(img_bgr) if is_digital_hint is None else bool(is_digital_hint)
    meta: dict[str, Any] = {
        "mode": "digital" if is_digital else "physical",
        "was_inverted": False,
        "perspective_warped": False,
        "deskew_deg": 0.0,
        "illumination_leveled": False,
    }

    if is_digital:
        gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
        mean_l = float(np.mean(gray))
        median_l = float(np.median(gray))
        out = img_bgr
        if mean_l < 105.0 or median_l < 95.0:
            out = 255 - out
            meta["was_inverted"] = True
        out = _resize_digital(out)
        if enhance:
            # Gentle unsharp mask on digital retry — never CLAHE or binarization on UI fonts
            blur = cv2.GaussianBlur(out, (0, 0), sigmaX=1.0)
            out = cv2.addWeighted(out, 1.2, blur, -0.2, 0)
        return out, meta

    out, warped = _try_perspective_warp(img_bgr)
    meta["perspective_warped"] = warped
    if not warped:
        out, deg = _try_deskew(out)
        meta["deskew_deg"] = deg

    out = _resize_physical(out)

    if enhance:
        out = _apply_lab_shadow_leveling(out, morph=True)
        out = cv2.bilateralFilter(out, d=5, sigmaColor=35, sigmaSpace=35)
        blur = cv2.GaussianBlur(out, (0, 0), sigmaX=1.0)
        out = cv2.addWeighted(out, 1.25, blur, -0.25, 0)
        meta["illumination_leveled"] = True
    else:
        lab = cv2.cvtColor(out, cv2.COLOR_BGR2LAB)
        l_ch = lab[:, :, 0]
        h, w = l_ch.shape[:2]
        mh, mw = h // 2, w // 2
        quad_means = [
            float(np.mean(l_ch[:mh, :mw])),
            float(np.mean(l_ch[:mh, mw:])),
            float(np.mean(l_ch[mh:, :mw])),
            float(np.mean(l_ch[mh:, mw:])),
        ]
        if max(quad_means) - min(quad_means) > 35.0:
            out = _apply_lab_shadow_leveling(out, morph=False)
            meta["illumination_leveled"] = True

    return out, meta
