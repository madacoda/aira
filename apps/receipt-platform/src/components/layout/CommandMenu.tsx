"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  BarChart3,
  Check,
  FileSpreadsheet,
  History,
  MessageSquare,
  Monitor,
  Moon,
  Receipt,
  Sun,
  Upload,
} from "lucide-react";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import { formatReceiptMerchant, formatReceiptTotal } from "@/lib/format";
import type { ReceiptRecord } from "@/lib/ports";
import type { ThemePreference } from "@/lib/theme";

const QUICK_PROMPTS = [
  "What did I eat last?",
  "Total food spending this month",
  "Terakhir aku makan apa?",
  "Struk mana yang belum dicek?",
];

interface CommandMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  themePref: ThemePreference;
  onThemeChange: (next: ThemePreference) => void;
  pendingCount: number;
}

export function CommandMenu({
  open,
  onOpenChange,
  themePref,
  onThemeChange,
  pendingCount,
}: CommandMenuProps) {
  const router = useRouter();
  const [recent, setRecent] = useState<ReceiptRecord[]>([]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    fetch("/api/receipts?limit=15&sort=created_at", { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json()) as { items?: ReceiptRecord[] };
        setRecent(json.items ?? []);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [open]);

  function run(action: () => void) {
    onOpenChange(false);
    action();
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Search & commands"
      description="Jump to pages, receipts, spending questions, or appearance."
    >
      <Command>
        <CommandInput placeholder="Search receipts, pages, or ask a question..." />
        <CommandList>
          <CommandEmpty>No matching results.</CommandEmpty>

          <CommandGroup heading="Navigate">
            <CommandItem value="insights dashboard spending home" onSelect={() => run(() => router.push("/"))}>
              <BarChart3 className="size-4 text-muted-foreground" />
              <span>Insights</span>
              <CommandShortcut>G I</CommandShortcut>
            </CommandItem>
            <CommandItem value="receipts ledger table list" onSelect={() => run(() => router.push("/receipts"))}>
              <Receipt className="size-4 text-muted-foreground" />
              <span>Receipts</span>
              <CommandShortcut>G R</CommandShortcut>
            </CommandItem>
            <CommandItem
              value="needs review pending verify queue"
              onSelect={() => run(() => router.push("/receipts?status=needs_review"))}
            >
              <AlertCircle className="size-4 text-amber-600 dark:text-amber-400" />
              <span>Needs review</span>
              {pendingCount > 0 && (
                <CommandShortcut className="tabular-nums text-amber-700 dark:text-amber-400">
                  {pendingCount}
                </CommandShortcut>
              )}
            </CommandItem>
            <CommandItem value="upload scan receipt image pdf" onSelect={() => run(() => router.push("/upload"))}>
              <Upload className="size-4 text-muted-foreground" />
              <span>Upload receipt</span>
              <CommandShortcut>G U</CommandShortcut>
            </CommandItem>
            <CommandItem value="ask chat ai assistant question" onSelect={() => run(() => router.push("/chat"))}>
              <MessageSquare className="size-4 text-muted-foreground" />
              <span>Ask AI</span>
              <CommandShortcut>G A</CommandShortcut>
            </CommandItem>
          </CommandGroup>

          <CommandSeparator />
          <CommandGroup heading="Tools">
            <CommandItem
              value="tools parser insight csv profiler stream benchmark"
              onSelect={() => run(() => router.push("/tools/parser-insight"))}
            >
              <FileSpreadsheet className="size-4 text-muted-foreground" />
              <span>Parser Insight</span>
              <CommandShortcut>G P</CommandShortcut>
            </CommandItem>
            <CommandItem
              value="tools activity audit log history users"
              onSelect={() => run(() => router.push("/activity"))}
            >
              <History className="size-4 text-muted-foreground" />
              <span>Activity Log</span>
              <CommandShortcut>G L</CommandShortcut>
            </CommandItem>
          </CommandGroup>

          {recent.length > 0 && (
            <>
              <CommandSeparator />
              <CommandGroup heading="Recent receipts">
                {recent.map((r) => {
                  const label = formatReceiptMerchant(r).label;
                  const searchVal = `${label} ${r.purchase_local_date} ${r.currency} ${r.total_amount} ${r.id}`;
                  return (
                    <CommandItem
                      key={r.id}
                      value={searchVal}
                      onSelect={() => run(() => router.push(`/receipts/${r.id}`))}
                    >
                      <Receipt className="size-4 text-muted-foreground" />
                      <span className="truncate">{label}</span>
                      <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
                        {formatReceiptTotal(r).label}
                      </span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </>
          )}

          <CommandSeparator />
          <CommandGroup heading="Quick questions">
            {QUICK_PROMPTS.map((prompt) => (
              <CommandItem
                key={prompt}
                value={`ask ${prompt}`}
                onSelect={() => run(() => router.push(`/chat?q=${encodeURIComponent(prompt)}`))}
              >
                <MessageSquare className="size-4 text-muted-foreground" />
                <span className="truncate">{prompt}</span>
              </CommandItem>
            ))}
          </CommandGroup>

          <CommandSeparator />
          <CommandGroup heading="Appearance">
            <CommandItem value="theme system auto os" onSelect={() => run(() => onThemeChange("system"))}>
              <Monitor className="size-4 text-muted-foreground" />
              <span>Theme: System</span>
              {themePref === "system" && <Check className="ml-auto size-4 text-primary" />}
            </CommandItem>
            <CommandItem value="theme light paper" onSelect={() => run(() => onThemeChange("light"))}>
              <Sun className="size-4 text-muted-foreground" />
              <span>Theme: Light</span>
              {themePref === "light" && <Check className="ml-auto size-4 text-primary" />}
            </CommandItem>
            <CommandItem value="theme dark obsidian" onSelect={() => run(() => onThemeChange("dark"))}>
              <Moon className="size-4 text-muted-foreground" />
              <span>Theme: Dark</span>
              {themePref === "dark" && <Check className="ml-auto size-4 text-primary" />}
            </CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
