import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";

const APP_ROOT = resolve(import.meta.dir, "..");
const PUBLIC_DIR = join(APP_ROOT, "public");
const ICONS_DIR = join(PUBLIC_DIR, "icons");
const BRAND_DIR = join(PUBLIC_DIR, "brand");
const APP_DIR = join(APP_ROOT, "src", "app");

const OG_ALT =
  "AIRA food receipt tracker showing a verified Kopi Kenangan SCBD receipt in IDR with scanned line items and total.";

const PALETTE = {
  pineTop: "#06755F",
  pineMid: "#005A48",
  pineBottom: "#004638",
  pineSolidLight: "#00624F",
  pineSolidDark: "#0A6B57",
  darkRim: "#3BB293",
  darkGradTop: "#0E7B64",
  darkGradBottom: "#075747",
  alabaster: "#F8FBFA",
  paper: "#F8F7F5",
  ink: "#111316",
  obsidian: "#0B0D10",
  obsidianGlow: "#0D1614",
  scanBeam: "#6CF0CA",
  bracket: "#7EEBD0",
  mutedLight: "#5A5E63",
  mutedDark: "#9A9DA2",
  okLight: "#0B743A",
  okBg: "#E6F4EC",
} as const;

interface AGeometryParams {
  topY: number;
  bottomY: number;
  apexHalfWidth: number;
  baseHalfWidth: number;
  legWidth: number;
  beamTopY: number;
  beamBottomY: number;
  beamLeftX: number;
  beamRightX: number;
  beamGap: number;
  beamRadius: number;
  centerX?: number;
}

function fmt(n: number): string {
  return Number(n.toFixed(2)).toString();
}

function buildAGeometry(p: AGeometryParams) {
  const cx = p.centerX ?? 16;
  const h = p.bottomY - p.topY;
  const halfSpread = p.baseHalfWidth - p.apexHalfWidth;
  const slope = halfSpread / h;

  const xOuterLeft = (y: number) => cx - p.apexHalfWidth - (y - p.topY) * slope;
  const xOuterRight = (y: number) => cx + p.apexHalfWidth + (y - p.topY) * slope;
  const xInnerLeft = (y: number) => xOuterLeft(y) + p.legWidth;
  const xInnerRight = (y: number) => xOuterRight(y) - p.legWidth;

  // Exact y where inner left and inner right edges meet
  const innerApexY = p.topY + (p.legWidth - p.apexHalfWidth) / slope;

  const upperCutY = p.beamTopY - p.beamGap;
  const lowerCutY = p.beamBottomY + p.beamGap;

  const upperArchPath = [
    `M ${fmt(xOuterLeft(p.topY))} ${fmt(p.topY)}`,
    `L ${fmt(xOuterRight(p.topY))} ${fmt(p.topY)}`,
    `L ${fmt(xOuterRight(upperCutY))} ${fmt(upperCutY)}`,
    `L ${fmt(xInnerRight(upperCutY))} ${fmt(upperCutY)}`,
    `L ${fmt(cx)} ${fmt(innerApexY)}`,
    `L ${fmt(xInnerLeft(upperCutY))} ${fmt(upperCutY)}`,
    `L ${fmt(xOuterLeft(upperCutY))} ${fmt(upperCutY)}`,
    "Z",
  ].join(" ");

  const leftFootPath = [
    `M ${fmt(xOuterLeft(lowerCutY))} ${fmt(lowerCutY)}`,
    `L ${fmt(xInnerLeft(lowerCutY))} ${fmt(lowerCutY)}`,
    `L ${fmt(xInnerLeft(p.bottomY))} ${fmt(p.bottomY)}`,
    `L ${fmt(xOuterLeft(p.bottomY))} ${fmt(p.bottomY)}`,
    "Z",
  ].join(" ");

  const rightFootPath = [
    `M ${fmt(xInnerRight(lowerCutY))} ${fmt(lowerCutY)}`,
    `L ${fmt(xOuterRight(lowerCutY))} ${fmt(lowerCutY)}`,
    `L ${fmt(xOuterRight(p.bottomY))} ${fmt(p.bottomY)}`,
    `L ${fmt(xInnerRight(p.bottomY))} ${fmt(p.bottomY)}`,
    "Z",
  ].join(" ");

  const beamWidth = p.beamRightX - p.beamLeftX;
  const beamHeight = p.beamBottomY - p.beamTopY;

  const scanWashPath = [
    `M ${fmt(xInnerLeft(lowerCutY))} ${fmt(lowerCutY)}`,
    `L ${fmt(xInnerRight(lowerCutY))} ${fmt(lowerCutY)}`,
    `L ${fmt(xInnerRight(p.bottomY))} ${fmt(p.bottomY)}`,
    `L ${fmt(xInnerLeft(p.bottomY))} ${fmt(p.bottomY)}`,
    "Z",
  ].join(" ");

  return {
    upperArchPath,
    leftFootPath,
    rightFootPath,
    scanWashPath,
    beam: {
      x: fmt(p.beamLeftX),
      y: fmt(p.beamTopY),
      width: fmt(beamWidth),
      height: fmt(beamHeight),
      rx: fmt(p.beamRadius),
    },
  };
}

const STANDARD_PARAMS: AGeometryParams = {
  topY: 7.0,
  bottomY: 25.0,
  apexHalfWidth: 2.0,
  baseHalfWidth: 7.8,
  legWidth: 3.5,
  beamTopY: 18.0,
  beamBottomY: 20.3,
  beamLeftX: 6.2,
  beamRightX: 25.8,
  beamGap: 1.2,
  beamRadius: 1.15,
};

const MICRO_PARAMS: AGeometryParams = {
  topY: 5.5,
  bottomY: 26.5,
  apexHalfWidth: 2.5,
  baseHalfWidth: 9.5,
  legWidth: 4.2,
  beamTopY: 17.5,
  beamBottomY: 20.5,
  beamLeftX: 4.5,
  beamRightX: 27.5,
  beamGap: 1.1,
  beamRadius: 1.5,
};

const MONO_PARAMS: AGeometryParams = {
  ...STANDARD_PARAMS,
  beamGap: 1.4,
};

function viewfinderPaths(inset: number, arm: number): string {
  const max = 32 - inset;
  return [
    `M ${fmt(inset)} ${fmt(inset + arm)} V ${fmt(inset)} H ${fmt(inset + arm)}`,
    `M ${fmt(max - arm)} ${fmt(inset)} H ${fmt(max)} V ${fmt(inset + arm)}`,
    `M ${fmt(inset)} ${fmt(max - arm)} V ${fmt(max)} H ${fmt(inset + arm)}`,
    `M ${fmt(max - arm)} ${fmt(max)} H ${fmt(max)} V ${fmt(max - arm)}`,
  ].join(" ");
}

function buildMicroFaviconSvg(): string {
  const g = buildAGeometry(MICRO_PARAMS);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">
  <rect width="32" height="32" rx="7.5" fill="${PALETTE.pineSolidLight}"/>
  <path d="${g.upperArchPath} ${g.leftFootPath} ${g.rightFootPath}" fill="${PALETTE.alabaster}"/>
  <rect x="${g.beam.x}" y="${g.beam.y}" width="${g.beam.width}" height="${g.beam.height}" rx="${g.beam.rx}" fill="${PALETTE.scanBeam}"/>
</svg>
`;
}

function buildAdaptiveIconSvg(): string {
  const g = buildAGeometry(STANDARD_PARAMS);
  const brackets = viewfinderPaths(4.2, 3.2);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">
  <style>
    .aira-tile { fill: ${PALETTE.pineSolidLight}; stroke: none; }
    .aira-bracket { stroke: ${PALETTE.bracket}; stroke-opacity: 0.52; }
    @media (prefers-color-scheme: dark) {
      .aira-tile { fill: ${PALETTE.pineSolidDark}; stroke: ${PALETTE.darkRim}; stroke-width: 1; }
      .aira-bracket { stroke: ${PALETTE.scanBeam}; stroke-opacity: 0.62; }
    }
  </style>
  <rect class="aira-tile" x="0.5" y="0.5" width="31" height="31" rx="7"/>
  <path class="aira-bracket" d="${brackets}" fill="none" stroke-width="1.25" stroke-linecap="square" stroke-linejoin="miter"/>
  <path d="${g.upperArchPath} ${g.leftFootPath} ${g.rightFootPath}" fill="${PALETTE.alabaster}"/>
  <rect x="${g.beam.x}" y="${g.beam.y}" width="${g.beam.width}" height="${g.beam.height}" rx="${g.beam.rx}" fill="${PALETTE.scanBeam}"/>
</svg>
`;
}

function buildMonoSilhouetteSvg(color: string, width = 32): string {
  const g = buildAGeometry(MONO_PARAMS);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${width}" height="${width}">
  <path d="${g.upperArchPath} ${g.leftFootPath} ${g.rightFootPath}" fill="${color}"/>
  <rect x="${g.beam.x}" y="${g.beam.y}" width="${g.beam.width}" height="${g.beam.height}" rx="${g.beam.rx}" fill="${color}"/>
</svg>
`;
}

function buildMasterArtworkGroup(includeWash = true): string {
  const g = buildAGeometry(STANDARD_PARAMS);
  const brackets = viewfinderPaths(4.0, 3.0);
  const wash = includeWash
    ? `    <path d="${g.scanWashPath}" fill="url(#aira-scan-wash)"/>\n`
    : "";
  return `  <g transform="scale(16)">
    <path d="${brackets}" fill="none" stroke="${PALETTE.bracket}" stroke-opacity="0.48" stroke-width="1.05" stroke-linecap="square" stroke-linejoin="miter"/>
${wash}    <path d="${g.upperArchPath} ${g.leftFootPath} ${g.rightFootPath}" fill="${PALETTE.alabaster}"/>
    <rect x="${g.beam.x}" y="${g.beam.y}" width="${g.beam.width}" height="${g.beam.height}" rx="${g.beam.rx}" fill="${PALETTE.scanBeam}"/>
  </g>`;
}

function buildLedgerGridPattern(id: string, step: number, stroke: string, opacity: number): string {
  return `<pattern id="${id}" width="${step}" height="${step}" patternUnits="userSpaceOnUse">
      <path d="M ${step} 0 L 0 0 0 ${step}" fill="none" stroke="${stroke}" stroke-width="1" stroke-opacity="${opacity}"/>
    </pattern>`;
}

function buildBrandMasterSvg(variant: "light" | "dark"): string {
  const isDark = variant === "dark";
  const topColor = isDark ? PALETTE.darkGradTop : PALETTE.pineTop;
  const midColor = isDark ? "#0A6A56" : PALETTE.pineMid;
  const bottomColor = isDark ? PALETTE.darkGradBottom : PALETTE.pineBottom;
  const rimStroke = isDark ? PALETTE.darkRim : "#FFFFFF";
  const rimOpacity = isDark ? "0.52" : "0.14";
  const rimWidth = isDark ? 4 : 2;
  const rimInset = rimWidth / 2;
  const rimSize = 512 - rimWidth;
  const rimRadius = 116 - rimInset;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="aira-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${topColor}"/>
      <stop offset="52%" stop-color="${midColor}"/>
      <stop offset="100%" stop-color="${bottomColor}"/>
    </linearGradient>
    <linearGradient id="aira-scan-wash" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${PALETTE.scanBeam}" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="${PALETTE.scanBeam}" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="aira-tile-clip">
      <rect width="512" height="512" rx="116"/>
    </clipPath>
    ${buildLedgerGridPattern("aira-grid", 32, "#FFFFFF", 0.04)}
  </defs>
  <g clip-path="url(#aira-tile-clip)">
    <rect width="512" height="512" fill="url(#aira-bg)"/>
    <rect width="512" height="512" fill="url(#aira-grid)"/>
    <rect x="${rimInset}" y="${rimInset}" width="${rimSize}" height="${rimSize}" fill="none" stroke="${rimStroke}" stroke-opacity="${rimOpacity}" stroke-width="${rimWidth}" rx="${rimRadius}"/>
${buildMasterArtworkGroup(true)}
  </g>
</svg>
`;
}

function buildFullBleedAppIconSvg(mode: "apple" | "maskable"): string {
  const artworkScale = mode === "maskable" ? 0.68 : 0.86;
  const g = buildAGeometry(STANDARD_PARAMS);
  const brackets = viewfinderPaths(4.0, 3.0);
  const offset = (512 - 512 * artworkScale) / 2;
  const innerScale = 16 * artworkScale;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="aira-fb-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${PALETTE.pineTop}"/>
      <stop offset="52%" stop-color="${PALETTE.pineMid}"/>
      <stop offset="100%" stop-color="${PALETTE.pineBottom}"/>
    </linearGradient>
    <linearGradient id="aira-scan-wash" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${PALETTE.scanBeam}" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="${PALETTE.scanBeam}" stop-opacity="0"/>
    </linearGradient>
    ${buildLedgerGridPattern("aira-fb-grid", 32, "#FFFFFF", 0.04)}
  </defs>
  <rect width="512" height="512" fill="url(#aira-fb-bg)"/>
  <rect width="512" height="512" fill="url(#aira-fb-grid)"/>
  <g transform="translate(${fmt(offset)} ${fmt(offset)}) scale(${fmt(innerScale)})">
    <path d="${brackets}" fill="none" stroke="${PALETTE.bracket}" stroke-opacity="0.48" stroke-width="1.05" stroke-linecap="square" stroke-linejoin="miter"/>
    <path d="${g.scanWashPath}" fill="url(#aira-scan-wash)"/>
    <path d="${g.upperArchPath} ${g.leftFootPath} ${g.rightFootPath}" fill="${PALETTE.alabaster}"/>
    <rect x="${g.beam.x}" y="${g.beam.y}" width="${g.beam.width}" height="${g.beam.height}" rx="${g.beam.rx}" fill="${PALETTE.scanBeam}"/>
  </g>
</svg>
`;
}

function buildOpenGraphSvg(): string {
  const g = buildAGeometry(STANDARD_PARAMS);
  const brackets = viewfinderPaths(4.2, 3.2);
  const pill = (x: number, y: number, w: number, text: string) => `
    <g>
      <rect x="${x}" y="${y}" width="${w}" height="38" rx="19" fill="#131918" stroke="#243531" stroke-width="1"/>
      <circle cx="${x + 19}" cy="${y + 19}" r="4" fill="${PALETTE.scanBeam}"/>
      <text x="${x + 32}" y="${y + 24}" font-family="Consolas, 'Courier New', monospace" font-size="14" font-weight="600" fill="#DDE5E2">${text}</text>
    </g>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630">
  <defs>
    <linearGradient id="og-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${PALETTE.obsidian}"/>
      <stop offset="65%" stop-color="${PALETTE.obsidianGlow}"/>
      <stop offset="100%" stop-color="#091C17"/>
    </linearGradient>
    <radialGradient id="og-glow" cx="0.78" cy="0.5" r="0.45">
      <stop offset="0%" stop-color="${PALETTE.pineTop}" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="${PALETTE.pineTop}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="og-icon-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${PALETTE.pineTop}"/>
      <stop offset="100%" stop-color="${PALETTE.pineBottom}"/>
    </linearGradient>
    <linearGradient id="og-scan-sweep" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${PALETTE.darkRim}" stop-opacity="0.15"/>
      <stop offset="20%" stop-color="${PALETTE.scanBeam}" stop-opacity="1"/>
      <stop offset="80%" stop-color="${PALETTE.scanBeam}" stop-opacity="1"/>
      <stop offset="100%" stop-color="${PALETTE.darkRim}" stop-opacity="0.15"/>
    </linearGradient>
    <linearGradient id="og-scan-wash" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${PALETTE.darkRim}" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="${PALETTE.darkRim}" stop-opacity="0"/>
    </linearGradient>
    <filter id="card-shadow" x="-10%" y="-10%" width="120%" height="125%">
      <feDropShadow dx="0" dy="18" stdDeviation="24" flood-color="#000000" flood-opacity="0.5"/>
    </filter>
    ${buildLedgerGridPattern("og-grid", 40, "#FFFFFF", 0.035)}
  </defs>

  <rect width="1200" height="630" fill="url(#og-bg)"/>
  <rect width="1200" height="630" fill="url(#og-grid)"/>
  <rect width="1200" height="630" fill="url(#og-glow)"/>
  <rect x="20" y="20" width="1160" height="590" rx="22" fill="none" stroke="#FFFFFF" stroke-opacity="0.08" stroke-width="1"/>

  <!-- Left column: Brand lockup, headline, subtitle, capability pills -->
  <g transform="translate(76 88)">
    <rect width="68" height="68" rx="16" fill="url(#og-icon-bg)" stroke="#FFFFFF" stroke-opacity="0.14" stroke-width="1.2"/>
    <g transform="scale(2.125)">
      <path d="${brackets}" fill="none" stroke="${PALETTE.bracket}" stroke-opacity="0.48" stroke-width="1.05" stroke-linecap="square" stroke-linejoin="miter"/>
      <path d="${g.upperArchPath} ${g.leftFootPath} ${g.rightFootPath}" fill="${PALETTE.alabaster}"/>
      <rect x="${g.beam.x}" y="${g.beam.y}" width="${g.beam.width}" height="${g.beam.height}" rx="${g.beam.rx}" fill="${PALETTE.scanBeam}"/>
    </g>

    <text x="88" y="48" font-family="Segoe UI, Arial, sans-serif" font-size="38" font-weight="700" letter-spacing="1.2" fill="${PALETTE.alabaster}">AIRA</text>
    <rect x="204" y="20" width="106" height="29" rx="7" fill="#0F2621" stroke="#1E4E42" stroke-width="1"/>
    <text x="257" y="40" text-anchor="middle" font-family="Consolas, 'Courier New', monospace" font-size="13" font-weight="700" letter-spacing="0.8" fill="${PALETTE.scanBeam}">IDR · USD</text>
  </g>

  <text x="76" y="256" font-family="Segoe UI, Arial, sans-serif" font-size="54" font-weight="700" letter-spacing="-1.2" fill="${PALETTE.alabaster}">Track food receipts</text>
  <text x="76" y="324" font-family="Segoe UI, Arial, sans-serif" font-size="54" font-weight="700" letter-spacing="-1.2" fill="${PALETTE.scanBeam}">in IDR and USD.</text>

  <text x="76" y="388" font-family="Segoe UI, Arial, sans-serif" font-size="22" font-weight="400" fill="#A5AEB5">Upload photos or PDFs, review items and totals,</text>
  <text x="76" y="422" font-family="Segoe UI, Arial, sans-serif" font-size="22" font-weight="400" fill="#A5AEB5">and ask questions in English or Indonesian.</text>

  ${pill(76, 494, 188, "Photo &amp; PDF scan")}
  ${pill(278, 494, 134, "IDR &amp; USD")}
  ${pill(426, 494, 158, "English &amp; ID")}

  <!-- Right column: Stylized verified receipt slip -->
  <g transform="translate(708 82)">
    <!-- Subtle outer viewfinder brackets matching the brand icon -->
    <path d="M -16 20 V -16 H 20 M 396 -16 H 432 V 20 M -16 446 V 482 H 20 M 396 482 H 432 V 446"
          fill="none" stroke="${PALETTE.scanBeam}" stroke-opacity="0.58" stroke-width="2.5" stroke-linecap="square" stroke-linejoin="miter"/>

    <rect width="416" height="466" rx="22" fill="${PALETTE.paper}" filter="url(#card-shadow)"/>

    <!-- Card header -->
    <text x="28" y="46" font-family="Consolas, 'Courier New', monospace" font-size="12" font-weight="700" letter-spacing="1.2" fill="${PALETTE.mutedLight}">RECEIPT</text>
    <rect x="290" y="27" width="98" height="28" rx="14" fill="${PALETTE.okBg}"/>
    <text x="339" y="46" text-anchor="middle" font-family="Consolas, 'Courier New', monospace" font-size="12" font-weight="700" letter-spacing="0.6" fill="${PALETTE.okLight}">VERIFIED</text>

    <!-- Merchant -->
    <text x="28" y="96" font-family="Segoe UI, Arial, sans-serif" font-size="23" font-weight="700" fill="${PALETTE.ink}">Kopi Kenangan SCBD</text>
    <text x="28" y="122" font-family="Consolas, 'Courier New', monospace" font-size="13" fill="${PALETTE.mutedLight}">2026-12-20 · QRIS · IDR</text>

    <line x1="28" y1="146" x2="388" y2="146" stroke="#DDDAD4" stroke-width="1" stroke-dasharray="4 4"/>

    <!-- Row 1 -->
    <text x="28" y="186" font-family="Segoe UI, Arial, sans-serif" font-size="16" font-weight="500" fill="#2A2E33">1x  Kopi Kenangan Mantan</text>
    <text x="388" y="186" text-anchor="end" font-family="Consolas, 'Courier New', monospace" font-size="16" font-weight="600" fill="${PALETTE.ink}">22,000</text>

    <!-- Active scanned Row 2 -->
    <rect x="14" y="208" width="388" height="50" rx="10" fill="#DDF7EE"/>
    <rect x="14" y="254" width="388" height="32" fill="url(#og-scan-wash)"/>
    <text x="28" y="239" font-family="Segoe UI, Arial, sans-serif" font-size="16" font-weight="700" fill="${PALETTE.pineSolidLight}">1x  Chicken Katsu Toast</text>
    <text x="388" y="239" text-anchor="end" font-family="Consolas, 'Courier New', monospace" font-size="16" font-weight="700" fill="${PALETTE.pineSolidLight}">28,000</text>
    <rect x="2" y="255" width="412" height="5" rx="2.5" fill="url(#og-scan-sweep)"/>

    <!-- Row 3 -->
    <text x="28" y="299" font-family="Segoe UI, Arial, sans-serif" font-size="16" font-weight="500" fill="#4B5056">Tax &amp; Service (Incl.)</text>
    <text x="388" y="299" text-anchor="end" font-family="Consolas, 'Courier New', monospace" font-size="16" font-weight="600" fill="${PALETTE.ink}">12,000</text>

    <line x1="28" y1="326" x2="388" y2="326" stroke="#DDDAD4" stroke-width="1"/>

    <!-- Check line -->
    <circle cx="38" cy="356" r="8" fill="${PALETTE.okBg}"/>
    <path d="M 34.5 356 L 37 358.5 L 42 353.5" fill="none" stroke="${PALETTE.okLight}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
    <text x="54" y="361" font-family="Segoe UI, Arial, sans-serif" font-size="14" font-weight="600" fill="${PALETTE.okLight}">Items and total match</text>

    <!-- Footer total bar -->
    <rect x="24" y="384" width="368" height="60" rx="14" fill="${PALETTE.ink}"/>
    <text x="44" y="419" font-family="Consolas, 'Courier New', monospace" font-size="12" font-weight="700" letter-spacing="1" fill="${PALETTE.mutedDark}">TOTAL</text>
    <text x="372" y="422" text-anchor="end" font-family="Consolas, 'Courier New', monospace" font-size="22" font-weight="700" fill="${PALETTE.scanBeam}">IDR 62,000</text>
  </g>
</svg>
`;
}

function packIco(pngFrames: Array<{ size: number; data: Buffer }>): Buffer {
  const count = pngFrames.length;
  const headerSize = 6 + count * 16;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(count, 4);

  let offset = headerSize;
  const parts: Buffer[] = [header];
  for (let i = 0; i < count; i++) {
    const frame = pngFrames[i]!;
    const entryOffset = 6 + i * 16;
    const dim = frame.size >= 256 ? 0 : frame.size;
    header.writeUInt8(dim, entryOffset + 0); // width
    header.writeUInt8(dim, entryOffset + 1); // height
    header.writeUInt8(0, entryOffset + 2); // palette count
    header.writeUInt8(0, entryOffset + 3); // reserved
    header.writeUInt16LE(1, entryOffset + 4); // planes
    header.writeUInt16LE(32, entryOffset + 6); // bpp
    header.writeUInt32LE(frame.data.length, entryOffset + 8);
    header.writeUInt32LE(offset, entryOffset + 12);
    offset += frame.data.length;
    parts.push(frame.data);
  }
  return Buffer.concat(parts);
}

async function svgToPng(svg: string, width: number, height: number, flattenBg?: string): Promise<Buffer> {
  const img = sharp(Buffer.from(svg, "utf8"), { density: Math.max(72, Math.round((width / 512) * 300)) }).resize(
    width,
    height,
    { fit: "fill" },
  );
  if (flattenBg) {
    return img.flatten({ background: flattenBg }).png({ compressionLevel: 9 }).toBuffer();
  }
  return img.png({ compressionLevel: 9 }).toBuffer();
}

async function buildQaSheet(
  qaPath: string,
  assets: {
    png16: Buffer;
    png32: Buffer;
    png48: Buffer;
    apple180: Buffer;
    icon512: Buffer;
    maskable512: Buffer;
    darkSvg: string;
  },
): Promise<void> {
  const width = 1280;
  const height = 740;
  const half = height / 2;

  const baseSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect x="0" y="0" width="${width}" height="${half}" fill="#F5F5F5"/>
  <rect x="0" y="${half}" width="${width}" height="${half}" fill="#202124"/>
  <line x1="0" y1="${half}" x2="${width}" y2="${half}" stroke="#888888" stroke-opacity="0.35"/>

  <text x="36" y="38" font-family="Segoe UI, Arial, sans-serif" font-size="16" font-weight="700" fill="#1F2328">LIGHT SURFACE (#F5F5F5) — Optical Scale &amp; Safe-Zone QA</text>
  <text x="36" y="${half + 38}" font-family="Segoe UI, Arial, sans-serif" font-size="16" font-weight="700" fill="#F1F3F4">DARK SURFACE (#202124) — Optical Scale &amp; Safe-Zone QA</text>

  <!-- Labels row -->
  ${[
    { x: 64, label: "16px" },
    { x: 162, label: "32px" },
    { x: 274, label: "48px" },
    { x: 460, label: "180px Apple" },
    { x: 740, label: "512px (scaled 200)" },
    { x: 1030, label: "Maskable 80% safe" },
  ]
    .map(
      (item) => `
    <text x="${item.x}" y="318" text-anchor="middle" font-family="Consolas, monospace" font-size="13" fill="#57606A">${item.label}</text>
    <text x="${item.x}" y="${half + 318}" text-anchor="middle" font-family="Consolas, monospace" font-size="13" fill="#9AA0A6">${item.label}</text>`,
    )
    .join("")}

  <!-- 80% safe circle overlays on maskable previews -->
  <circle cx="1030" cy="180" r="80" fill="none" stroke="#FF4D4F" stroke-width="2" stroke-dasharray="6 4"/>
  <circle cx="1030" cy="${half + 180}" r="80" fill="none" stroke="#FF4D4F" stroke-width="2" stroke-dasharray="6 4"/>
</svg>`;

  const icon200 = await sharp(assets.icon512).resize(200, 200).png().toBuffer();
  const dark200 = await svgToPng(assets.darkSvg, 200, 200);
  const mask200 = await sharp(assets.maskable512).resize(200, 200).png().toBuffer();
  const dark48 = await svgToPng(assets.darkSvg, 48, 48);
  const dark32 = await svgToPng(assets.darkSvg, 32, 32);

  await mkdir(dirname(qaPath), { recursive: true });
  await sharp(Buffer.from(baseSvg, "utf8"))
    .composite([
      // Light row
      { input: assets.png16, left: 56, top: 172 },
      { input: assets.png32, left: 146, top: 164 },
      { input: assets.png48, left: 250, top: 156 },
      { input: assets.apple180, left: 370, top: 90 },
      { input: icon200, left: 640, top: 80 },
      { input: mask200, left: 930, top: 80 },
      // Dark row
      { input: assets.png16, left: 56, top: half + 172 },
      { input: dark32, left: 146, top: half + 164 },
      { input: dark48, left: 250, top: half + 156 },
      { input: assets.apple180, left: 370, top: half + 90 },
      { input: dark200, left: 640, top: half + 80 },
      { input: mask200, left: 930, top: half + 80 },
      // Re-draw dashed safe-zone guides on top of maskable previews
      {
        input: Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200">
            <rect width="200" height="200" fill="none" stroke="#FFFFFF" stroke-opacity="0.35" stroke-width="1"/>
            <circle cx="100" cy="100" r="80" fill="none" stroke="#FF5A5F" stroke-width="2" stroke-dasharray="6 4"/>
          </svg>`,
        ),
        left: 930,
        top: 80,
      },
      {
        input: Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200">
            <rect width="200" height="200" fill="none" stroke="#FFFFFF" stroke-opacity="0.35" stroke-width="1"/>
            <circle cx="100" cy="100" r="80" fill="none" stroke="#FF5A5F" stroke-width="2" stroke-dasharray="6 4"/>
          </svg>`,
        ),
        left: 930,
        top: half + 80,
      },
    ])
    .png()
    .toFile(qaPath);
}

async function main() {
  const qaIdx = process.argv.indexOf("--qa-sheet");
  const qaPath = qaIdx >= 0 ? process.argv[qaIdx + 1] : undefined;

  await Promise.all([
    mkdir(ICONS_DIR, { recursive: true }),
    mkdir(BRAND_DIR, { recursive: true }),
    mkdir(APP_DIR, { recursive: true }),
  ]);

  const microSvg = buildMicroFaviconSvg();
  const adaptiveIconSvg = buildAdaptiveIconSvg();
  const masterLightSvg = buildBrandMasterSvg("light");
  const masterDarkSvg = buildBrandMasterSvg("dark");
  const masterMonoSvg = buildMonoSilhouetteSvg("currentColor", 32);
  const safariPinnedTabSvg = buildMonoSilhouetteSvg("#000000", 32);
  const appleSvg = buildFullBleedAppIconSvg("apple");
  const maskableSvg = buildFullBleedAppIconSvg("maskable");
  const ogSvg = buildOpenGraphSvg();

  // Render rasters
  const png16 = await sharp(Buffer.from(microSvg, "utf8"), { density: 144 }).resize(16, 16).png().toBuffer();
  const png32 = await sharp(Buffer.from(adaptiveIconSvg, "utf8"), { density: 144 }).resize(32, 32).png().toBuffer();
  const png48 = await sharp(Buffer.from(adaptiveIconSvg, "utf8"), { density: 216 }).resize(48, 48).png().toBuffer();
  const icoBuffer = packIco([
    { size: 16, data: png16 },
    { size: 32, data: png32 },
    { size: 48, data: png48 },
  ]);

  const [icon192, icon512, icon512Maskable, apple180, master1024, ogPng] = await Promise.all([
    svgToPng(masterLightSvg, 192, 192),
    svgToPng(masterLightSvg, 512, 512),
    svgToPng(maskableSvg, 512, 512, PALETTE.pineMid),
    svgToPng(appleSvg, 180, 180, PALETTE.pineMid),
    svgToPng(masterLightSvg, 1024, 1024),
    svgToPng(ogSvg, 1200, 630, PALETTE.obsidian),
  ]);

  await Promise.all([
    writeFile(join(PUBLIC_DIR, "favicon.ico"), icoBuffer),
    writeFile(join(ICONS_DIR, "icon.svg"), adaptiveIconSvg, "utf8"),
    writeFile(join(ICONS_DIR, "icon-48.png"), png48),
    writeFile(join(ICONS_DIR, "icon-192.png"), icon192),
    writeFile(join(ICONS_DIR, "icon-512.png"), icon512),
    writeFile(join(ICONS_DIR, "icon-512-maskable.png"), icon512Maskable),
    writeFile(join(ICONS_DIR, "apple-touch-icon.png"), apple180),
    writeFile(join(ICONS_DIR, "safari-pinned-tab.svg"), safariPinnedTabSvg, "utf8"),
    writeFile(join(BRAND_DIR, "aira-icon.svg"), masterLightSvg, "utf8"),
    writeFile(join(BRAND_DIR, "aira-icon-dark.svg"), masterDarkSvg, "utf8"),
    writeFile(join(BRAND_DIR, "aira-icon-mono.svg"), masterMonoSvg, "utf8"),
    writeFile(join(BRAND_DIR, "aira-icon-1024.png"), master1024),
    writeFile(join(APP_DIR, "opengraph-image.png"), ogPng),
    writeFile(join(APP_DIR, "opengraph-image.alt.txt"), OG_ALT, "utf8"),
    writeFile(join(APP_DIR, "twitter-image.png"), ogPng),
    writeFile(join(APP_DIR, "twitter-image.alt.txt"), OG_ALT, "utf8"),
  ]);

  if (qaPath) {
    await buildQaSheet(qaPath, {
      png16,
      png32,
      png48,
      apple180,
      icon512,
      maskable512: icon512Maskable,
      darkSvg: masterDarkSvg,
    });
    console.log(`QA sheet written to ${qaPath}`);
  }

  console.log("Generated AIRA brand icons, favicon.ico, Apple/PWA icons, and OG/Twitter social cards.");
}

await main();
