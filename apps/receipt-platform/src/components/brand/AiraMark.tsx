import { useId } from "react";
import { cn } from "cn";

interface AiraMarkProps {
  className?: string;
  decorative?: boolean;
  title?: string;
}

/**
 * AIRA inline SVG brand mark ("The Scanned A-Slip") matching public/icons/icon.svg
 * and public/brand/aira-icon.svg. Uses unique gradient IDs via React useId() so multiple
 * instances (desktop sidebar, mobile header, mobile drawer) never collide in the DOM.
 */
export function AiraMark({
  className,
  decorative = true,
  title = "AIRA",
}: AiraMarkProps) {
  const uid = useId().replaceAll(":", "");
  const titleId = `${uid}-title`;
  const gradId = `${uid}-grad`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 32 32"
      fill="none"
      className={cn("size-7 shrink-0", className)}
      aria-hidden={decorative ? true : undefined}
      role={decorative ? undefined : "img"}
      aria-labelledby={decorative ? undefined : titleId}
      focusable="false"
    >
      {!decorative && <title id={titleId}>{title}</title>}
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#06755F" />
          <stop offset="100%" stopColor="#004D3E" />
        </linearGradient>
      </defs>
      {/* Pine-Teal tile (light) / Pine-Teal with luminous rim (dark) */}
      <rect
        x="0.5"
        y="0.5"
        width="31"
        height="31"
        rx="7"
        fill={`url(#${gradId})`}
        className="stroke-transparent dark:stroke-[#3BB293]"
        strokeWidth="1"
      />
      {/* 2D CV viewfinder corner brackets */}
      <path
        d="M 4 7 V 4 H 7 M 25 4 H 28 V 7 M 4 25 V 28 H 7 M 25 28 H 28 V 25"
        stroke="#7EEBD0"
        strokeOpacity="0.55"
        strokeWidth="1.25"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
      {/* Architectural flat-apex A split across the OCR scanline */}
      <path
        d="M 14 7 L 18 7 L 21.16 16.8 L 17.66 16.8 L 16 11.66 L 14.34 16.8 L 10.84 16.8 Z M 9.33 21.5 L 12.83 21.5 L 11.7 25 L 8.2 25 Z M 19.17 21.5 L 22.67 21.5 L 23.8 25 L 20.3 25 Z"
        fill="#F8FBFA"
      />
      {/* Luminous Teal OCR scan beam */}
      <rect x="6.2" y="18" width="19.6" height="2.3" rx="1.15" fill="#6CF0CA" />
    </svg>
  );
}
