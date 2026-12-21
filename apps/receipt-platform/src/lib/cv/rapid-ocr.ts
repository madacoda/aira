import { getLocalParts } from "../dates/resolve";
import type { VisionExtractorPort, VisionInput, VisionResult } from "../ports";
import { verifyExtractionPlausibility } from "./id-receipt-bank";
import { parseReceiptOcrTextWithProvenance } from "./ocr-text-parser";
import { reconstructSpatialLayout, type OcrBox } from "./spatial-layout";

interface SidecarOcrResponse {
  engine: string;
  width: number;
  height: number;
  latency_ms: number;
  cleansing: Record<string, unknown>;
  boxes: OcrBox[];
}

export class RapidOcrVisionExtractor implements VisionExtractorPort {
  readonly name = "rapid_ocr";

  constructor(
    private readonly serviceUrl: string,
    private readonly timeoutMs = 25_000,
  ) {}

  private async callSidecar(
    imageBuffer: Buffer,
    enhance: boolean,
    isDigitalScreenshot?: boolean,
  ): Promise<SidecarOcrResponse> {
    const endpoint = `${this.serviceUrl.replace(/\/+$/, "")}/ocr`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      let res: Response;
      try {
        res = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            image_base64: imageBuffer.toString("base64"),
            enhance,
            is_digital_screenshot: isDigitalScreenshot ?? null,
          }),
          signal: controller.signal,
        });
      } catch (err) {
        const cause = (err as { cause?: { message?: string; code?: string } })?.cause;
        const detail = cause?.message || cause?.code || (err instanceof Error ? err.message : String(err));
        throw new Error(`OCR sidecar request to ${endpoint} failed: ${detail}`);
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`OCR sidecar HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      return (await res.json()) as SidecarOcrResponse;
    } finally {
      clearTimeout(timer);
    }
  }

  async extract(input: VisionInput): Promise<VisionResult> {
    const fallbackDate = getLocalParts(new Date(), input.defaultTimezone).date;
    const buffers: Buffer[] =
      input.originalImageBuffer && input.pages.length <= 1
        ? [input.originalImageBuffer]
        : input.pages.map((p) => p.buffer);

    if (buffers.length === 0) {
      throw new Error("No image buffers available for RapidOCR sidecar extraction.");
    }

    const combinedLines: string[] = [];
    const heroAmounts: string[] = [];
    const headerCandidates: string[] = [];
    let weightedConfSum = 0;
    let totalBoxes = 0;
    let droppedBoxes = 0;
    let droppedOutlierBoxes = 0;
    let singleLayout: ReturnType<typeof reconstructSpatialLayout> | null = null;
    let lastResp: SidecarOcrResponse | null = null;

    for (const buf of buffers) {
      // Pass originalImageBuffer with isDigitalScreenshot=undefined so OpenCV decides cleanly on untouched pixels
      const hint = input.originalImageBuffer && buffers.length === 1 ? undefined : input.isDigitalScreenshot;
      const resp = await this.callSidecar(buf, Boolean(input.contrastRetry), hint);
      lastResp = resp;
      const layout = reconstructSpatialLayout(resp.boxes, resp.width, resp.height);
      if (buffers.length === 1) singleLayout = layout;
      if (layout.reconstructedText) combinedLines.push(layout.reconstructedText);
      for (const h of layout.heroAmounts) heroAmounts.push(h.amountRaw);
      for (const hc of layout.headerCandidates) headerCandidates.push(hc);
      weightedConfSum += layout.meanConfidence * Math.max(1, layout.keptBoxCount);
      totalBoxes += layout.keptBoxCount;
      droppedBoxes += layout.droppedBoxCount;
      droppedOutlierBoxes += layout.droppedOutlierBoxes;
    }

    const rawText = combinedLines.join("\n");
    const meanConfidence = totalBoxes > 0 ? Math.round((weightedConfSum / totalBoxes) * 1000) / 1000 : 0;

    const cleansingMode =
      typeof lastResp?.cleansing?.mode === "string" ? lastResp.cleansing.mode : undefined;
    const isDigitalScreenshot =
      cleansingMode === "digital"
        ? true
        : cleansingMode === "physical"
          ? false
          : input.isDigitalScreenshot;

    const { extraction, provenance } = parseReceiptOcrTextWithProvenance(rawText, fallbackDate, {
      heroAmounts,
      headerCandidates,
      meanOcrConfidence: meanConfidence,
      spatialRows: singleLayout?.structuredRows,
      medianHeight: singleLayout?.medianHeight,
      paperXMin: singleLayout?.paperXMin,
      paperXMax: singleLayout?.paperXMax,
      isDigitalScreenshot,
      isPdf: input.pages[0]?.mimeType === "application/pdf",
    });

    const enrichedProvenance = {
      ...provenance,
      source_kind: "rapid_ocr" as const,
      mean_ocr_confidence: meanConfidence,
    };

    const plausibility = verifyExtractionPlausibility(extraction, {
      hasExplicitDate: !/Date missing|Year inferred/i.test(extraction.extraction_notes ?? ""),
      meanOcrConfidence: meanConfidence,
    });

    const engineLabel = lastResp?.engine ?? "rapidocr-ppocrv5-latin";
    return {
      extraction,
      provider: this.name,
      model: `${engineLabel}+2d-spatial+id-bank-v3`,
      rawOcrText: rawText.slice(0, 12_000),
      provenance: enrichedProvenance,
      audit: {
        ocr_engine: engineLabel,
        ocr_languages: "latin+en+id",
        mean_ocr_confidence: meanConfidence,
        box_count: totalBoxes,
        dropped_low_conf_boxes: droppedBoxes,
        dropped_outlier_boxes: droppedOutlierBoxes,
        cleansing: lastResp?.cleansing ?? null,
        hero_totals: heroAmounts.slice(0, 4),
        verifier_score: plausibility.score,
        verifier_issues: plausibility.issues,
        provenance: enrichedProvenance,
        sidecar_latency_ms: lastResp?.latency_ms ?? null,
      },
    };
  }
}
