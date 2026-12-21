"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ExternalLink, RefreshCw, RotateCcw, RotateCw, ZoomIn, ZoomOut } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "cn";

interface ReceiptFilePreviewProps {
  receiptId: string;
  mimeType: string;
  alt: string;
  priority?: "high" | "low";
  maxHeightClass?: string;
  pdfHeightClass?: string;
}

const ZOOM_MIN = 75;
const ZOOM_MAX = 250;
const ZOOM_STEP = 25;

function ReceiptImagePreview({
  baseUrl,
  alt,
  priority,
  maxHeightClass,
}: {
  baseUrl: string;
  alt: string;
  priority?: "high" | "low";
  maxHeightClass: string;
}) {
  const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  const [zoom, setZoom] = useState(100);
  const [rotation, setRotation] = useState(0);
  const imgRef = useRef<HTMLImageElement>(null);

  const src = attempt === 0 ? baseUrl : `${baseUrl}?r=${attempt}`;
  const isTransformed = zoom !== 100 || rotation !== 0;

  useEffect(() => {
    const img = imgRef.current;
    if (!img || !img.complete) return;
    queueMicrotask(() => {
      setStatus(img.naturalWidth > 0 ? "loaded" : "error");
    });
  }, [src]);

  function handleRetry() {
    setStatus("loading");
    setAttempt((n) => n + 1);
  }

  function handleReset() {
    setZoom(100);
    setRotation(0);
  }

  if (status === "error") {
    return (
      <Alert
        variant="destructive"
        className="flex min-h-[220px] flex-col items-center justify-center gap-3 border-dashed border-amber-300 bg-amber-50/70 p-6 text-center text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/30 dark:text-amber-100"
      >
        <AlertTriangle className="size-6 text-amber-700 dark:text-amber-400" aria-hidden="true" />
        <AlertTitle className="text-sm font-medium">Couldn&apos;t load the receipt image.</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="outline" size="sm" onClick={handleRetry}>
            <RefreshCw className="size-3.5" aria-hidden="true" /> Retry
          </Button>
          <a
            href={baseUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            Open directly <ExternalLink className="size-3.5" aria-hidden="true" />
          </a>
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="flex w-full flex-col gap-2">
      <div className="flex items-center justify-between gap-1 rounded-lg border border-border bg-muted/50 px-1.5 py-1">
        <div className="flex items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Zoom out"
                  disabled={zoom <= ZOOM_MIN}
                  onClick={() => setZoom((z) => Math.max(ZOOM_MIN, z - ZOOM_STEP))}
                />
              }
            >
              <ZoomOut className="size-3.5" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>Zoom out</TooltipContent>
          </Tooltip>

          <span className="min-w-[3.25rem] text-center font-mono text-[11px] font-medium text-muted-foreground tabular-nums">
            {zoom}%
          </span>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Zoom in"
                  disabled={zoom >= ZOOM_MAX}
                  onClick={() => setZoom((z) => Math.min(ZOOM_MAX, z + ZOOM_STEP))}
                />
              }
            >
              <ZoomIn className="size-3.5" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>Zoom in</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Rotate 90 degrees"
                  onClick={() => setRotation((r) => (r + 90) % 360)}
                />
              }
            >
              <RotateCw className="size-3.5" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>Rotate 90°</TooltipContent>
          </Tooltip>

          {isTransformed && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={handleReset}
              className="ml-0.5 text-[11px] text-muted-foreground"
            >
              <RotateCcw className="size-3" aria-hidden="true" /> Reset
            </Button>
          )}
        </div>

        <a
          href={baseUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(
            buttonVariants({ variant: "ghost", size: "xs" }),
            "text-[11px] text-muted-foreground hover:text-foreground",
          )}
        >
          Open <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      </div>

      <div
        className={cn(
          "relative flex w-full overflow-auto rounded-lg border border-border bg-muted/35 p-2",
          maxHeightClass,
          status === "loading" ? "min-h-[220px] animate-pulse items-center justify-center" : "items-start justify-center",
        )}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          fetchPriority={priority}
          loading={priority === "low" ? "lazy" : undefined}
          onLoad={() => setStatus("loaded")}
          onError={() => setStatus("error")}
          style={{
            width: zoom === 100 ? "auto" : `${zoom}%`,
            maxWidth: zoom === 100 ? "100%" : "none",
            transform: rotation === 0 ? undefined : `rotate(${rotation}deg)`,
          }}
          className={cn(
            "mx-auto rounded-md border border-border/60 bg-card object-contain shadow-2xs transition-opacity",
            status === "loading" ? "opacity-0" : "opacity-100",
          )}
        />
      </div>
    </div>
  );
}

export function ReceiptFilePreview({
  receiptId,
  mimeType,
  alt,
  priority,
  maxHeightClass = "max-h-[540px]",
  pdfHeightClass = "h-[480px]",
}: ReceiptFilePreviewProps) {
  const baseUrl = `/api/receipts/${receiptId}/file`;

  if (mimeType === "application/pdf") {
    return (
      <div className="flex w-full flex-col gap-2">
        <iframe
          src={baseUrl}
          title={alt}
          className={cn(pdfHeightClass, "w-full rounded-lg border border-border bg-card")}
        />
        <a
          href={baseUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(
            buttonVariants({ variant: "ghost", size: "xs" }),
            "self-end text-muted-foreground hover:text-foreground",
          )}
        >
          Open PDF in new tab <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      </div>
    );
  }

  return (
    <ReceiptImagePreview
      key={receiptId}
      baseUrl={baseUrl}
      alt={alt}
      priority={priority}
      maxHeightClass={maxHeightClass}
    />
  );
}
