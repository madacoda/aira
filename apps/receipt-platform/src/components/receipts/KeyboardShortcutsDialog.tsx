"use client";

import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";

interface KeyboardShortcutsDialogProps {
  open: boolean;
  onClose: () => void;
}

const SECTIONS: Array<{
  heading: string;
  items: Array<{ keys: string[]; label: string }>;
}> = [
  {
    heading: "Ledger triage",
    items: [
      { keys: ["J", "↓"], label: "Move to next row" },
      { keys: ["K", "↑"], label: "Move to previous row" },
      { keys: ["Enter"], label: "Preview selected receipt" },
      { keys: ["E"], label: "Edit / review selected receipt" },
      { keys: ["X"], label: "Toggle row checkbox" },
      { keys: ["/"], label: "Focus merchant search" },
      { keys: ["Esc"], label: "Clear selected checkboxes" },
    ],
  },
  {
    heading: "Navigation",
    items: [
      { keys: ["⌘K", "Ctrl+K"], label: "Search & command palette" },
      { keys: ["["], label: "Toggle sidebar" },
      { keys: ["G", "I"], label: "Go to Insights" },
      { keys: ["G", "R"], label: "Go to Receipts" },
      { keys: ["G", "U"], label: "Go to Upload" },
      { keys: ["G", "A"], label: "Go to Ask" },
      { keys: ["?"], label: "Open this guide" },
    ],
  },
];

export function KeyboardShortcutsDialog({ open, onClose }: KeyboardShortcutsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = "";
      onClose();
    };
    dialog.addEventListener("close", handleClose);

    // Light-dismiss fallback for browsers without <dialog closedby="any"> (modern-web-guidance: dialog)
    const supportsClosedBy =
      typeof HTMLDialogElement !== "undefined" && "closedBy" in HTMLDialogElement.prototype;
    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) dialog.close();
      pressedOutside = false;
    };
    if (!supportsClosedBy) {
      dialog.addEventListener("pointerdown", onPointerDown);
      dialog.addEventListener("pointerup", onPointerUp);
    }

    return () => {
      dialog.removeEventListener("close", handleClose);
      if (!supportsClosedBy) {
        dialog.removeEventListener("pointerdown", onPointerDown);
        dialog.removeEventListener("pointerup", onPointerUp);
      }
    };
  }, [onClose]);

  return (
    <dialog
      ref={dialogRef}
      className="shortcuts-dialog"
      aria-labelledby="shortcuts-dialog-title"
      {...({ closedby: "any" } as Record<string, string>)}
    >
      <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
        <h1 id="shortcuts-dialog-title" className="text-sm font-semibold tracking-tight text-foreground">
          Keyboard shortcuts
        </h1>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          autoFocus
          onClick={() => dialogRef.current?.close("close")}
          aria-label="Close keyboard shortcuts"
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>

      <div className="space-y-5 overflow-y-auto px-5 py-4">
        {SECTIONS.map((section) => (
          <section key={section.heading} className="space-y-2">
            <h2 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              {section.heading}
            </h2>
            <ul className="divide-y divide-border/70">
              {section.items.map((item) => (
                <li key={item.label} className="flex items-center justify-between gap-4 py-2 text-xs">
                  <span className="text-foreground">{item.label}</span>
                  <span className="flex shrink-0 items-center gap-1">
                    {item.keys.map((k, i) => (
                      <span key={k} className="inline-flex items-center gap-1">
                        {i > 0 && section.heading === "Ledger triage" && (
                          <span className="text-[10px] text-muted-foreground">/</span>
                        )}
                        <kbd className="min-w-5 rounded border border-border bg-muted/70 px-1.5 py-0.5 text-center font-mono text-[10px] font-medium text-foreground">
                          {k}
                        </kbd>
                      </span>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>

      <div className="border-t border-border bg-muted/25 px-5 py-2.5 text-[11px] text-muted-foreground">
        Click outside or press <kbd className="rounded border border-border bg-background px-1 font-mono text-[10px]">Esc</kbd> to close.
      </div>
    </dialog>
  );
}
