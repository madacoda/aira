"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, Receipt, RotateCcw, Sparkles, SquarePen, Wrench } from "lucide-react";
import { ChatComposer } from "@/components/chat/ChatComposer";
import { ReceiptQuickSheet } from "@/components/receipts/ReceiptQuickSheet";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatMerchantLabel } from "@/lib/format";
import { cn } from "cn";

interface ToolInvocation {
  toolName: string;
  input: unknown;
  output: unknown;
}

interface ChatMsg {
  role: "user" | "assistant";
  content: string;
  provider?: string;
  mode?: string;
  toolInvocations?: ToolInvocation[];
}

const SESSION_STORAGE_KEY = "aira_chat_session_id";

const STARTERS = [
  { label: "Where did my money go this month?", tag: "EN" },
  { label: "This month vs last month", tag: "EN" },
  { label: "How much did I spend on coffee this month?", tag: "EN" },
  { label: "Uang makanku habis ke mana bulan ini?", tag: "ID" },
  { label: "Habis berapa buat ongkir bulan ini?", tag: "ID" },
  { label: "Struk mana yang belum dicek?", tag: "ID" },
];

const TOOL_LABELS: Record<string, string> = {
  resolve_date_range: "date range",
  get_food_purchases_by_date_range: "receipts",
  get_spending_summary: "spending totals",
  list_receipts: "receipts",
  search_food_purchases: "food search",
  get_receipt_detail: "receipt details",
  get_spending_insights: "insights",
};

const INLINE_MD_RE =
  /(\*\*[^*\n]+?\*\*|`[^`\n]+?`|(?<!\w)_(?!\s)[^_\n]+?(?<!\s)_(?!\w)|(?<!\w)\*(?!\s)[^*\n]+?(?<!\s)\*(?!\w))/g;

function renderInline(text: string, depth = 0): React.ReactNode[] {
  const tokens = text.split(INLINE_MD_RE);
  return tokens.map((tok, idx) => {
    if (tok.startsWith("**") && tok.endsWith("**") && tok.length > 4) {
      const inner = tok.slice(2, -2);
      return (
        <strong key={idx} className="font-semibold">
          {depth < 2 ? renderInline(inner, depth + 1) : inner}
        </strong>
      );
    }
    if (tok.startsWith("`") && tok.endsWith("`") && tok.length > 2) {
      return (
        <code key={idx} className="rounded bg-muted px-1 py-0.5 font-mono text-[12px] text-foreground">
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (
      (tok.startsWith("*") && tok.endsWith("*") && tok.length > 2) ||
      (tok.startsWith("_") && tok.endsWith("_") && tok.length > 2)
    ) {
      const inner = tok.slice(1, -1);
      return (
        <em key={idx} className="italic">
          {depth < 2 ? renderInline(inner, depth + 1) : inner}
        </em>
      );
    }
    return <Fragment key={idx}>{tok}</Fragment>;
  });
}

interface ParsedListItem {
  text: string;
  subBullets: string[];
  notes: string[];
}

function FormattedMessage({ content }: { content: string }) {
  const lines = content.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  let listType: "ul" | "ol" | null = null;
  let listItems: ParsedListItem[] = [];

  const flushList = (keySuffix: number) => {
    if (!listType || listItems.length === 0) return;
    const rendered = listItems.map((item, i) => (
      <li key={i}>
        {renderInline(item.text)}
        {item.notes.map((note, ni) => (
          <div key={ni} className="mt-0.5 text-xs text-muted-foreground">
            {renderInline(note)}
          </div>
        ))}
        {item.subBullets.length > 0 && (
          <ul className="mt-1 list-[circle] space-y-0.5 pl-4 text-[13px] text-muted-foreground">
            {item.subBullets.map((sb, si) => (
              <li key={si}>{renderInline(sb)}</li>
            ))}
          </ul>
        )}
      </li>
    ));
    blocks.push(
      listType === "ol" ? (
        <ol key={`ol-${keySuffix}`} className="my-2 list-decimal space-y-2 pl-5">
          {rendered}
        </ol>
      ) : (
        <ul key={`ul-${keySuffix}`} className="my-2 list-disc space-y-1.5 pl-5">
          {rendered}
        </ul>
      ),
    );
    listType = null;
    listItems = [];
  };

  lines.forEach((rawLine, idx) => {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushList(idx);
      return;
    }

    const isIndented = /^\s{2,}/.test(rawLine);
    if (isIndented && listItems.length > 0) {
      const current = listItems[listItems.length - 1]!;
      if (/^[-*]\s+/.test(trimmed)) {
        current.subBullets.push(trimmed.replace(/^[-*]\s+/, ""));
      } else {
        current.notes.push(trimmed);
      }
      return;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      if (listType !== "ol") flushList(idx);
      listType = "ol";
      listItems.push({ text: trimmed.replace(/^\d+\.\s+/, ""), subBullets: [], notes: [] });
      return;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      if (listType !== "ul") flushList(idx);
      listType = "ul";
      listItems.push({ text: trimmed.replace(/^[-*]\s+/, ""), subBullets: [], notes: [] });
      return;
    }

    flushList(idx);

    if (
      trimmed.startsWith("_") &&
      trimmed.endsWith("_") &&
      trimmed.length > 2 &&
      !trimmed.slice(1, -1).includes("_")
    ) {
      blocks.push(
        <p key={`fn-${idx}`} className="mt-2.5 border-t border-border/80 pt-2 text-xs leading-relaxed text-muted-foreground">
          {renderInline(trimmed.slice(1, -1))}
        </p>,
      );
      return;
    }

    blocks.push(
      <p key={`p-${idx}`} className={blocks.length > 0 ? "mt-2" : undefined}>
        {renderInline(trimmed)}
      </p>,
    );
  });
  flushList(lines.length);

  return <div className="space-y-0.5 leading-relaxed">{blocks}</div>;
}

function extractReceiptLinks(invocations?: ToolInvocation[]): Array<{ id: string; label: string }> {
  if (!invocations) return [];
  const seen = new Map<string, string>();
  for (const inv of invocations) {
    const out = inv.output as {
      receipt_id?: string;
      merchant_name?: string;
      receipts?: Array<{ receipt_id?: string; merchant_name?: string }>;
      matches?: Array<{ receipt_id?: string; merchant_name?: string; raw_name?: string }>;
      items?: Array<{ receipt_id?: string; merchant_name?: string }>;
      anomalies?: Array<{ receipt_id?: string; merchant_name?: string }>;
    } | null;
    if (!out) continue;
    if (out.receipt_id && !seen.has(out.receipt_id)) {
      seen.set(out.receipt_id, formatMerchantLabel(out.merchant_name, out.receipt_id.slice(0, 8)));
    }
    for (const r of out.receipts ?? []) {
      if (r.receipt_id && !seen.has(r.receipt_id)) {
        seen.set(r.receipt_id, formatMerchantLabel(r.merchant_name, r.receipt_id.slice(0, 8)));
      }
    }
    for (const r of out.items ?? []) {
      if (r.receipt_id && !seen.has(r.receipt_id)) {
        seen.set(r.receipt_id, formatMerchantLabel(r.merchant_name, r.receipt_id.slice(0, 8)));
      }
    }
    for (const r of out.anomalies ?? []) {
      if (r.receipt_id && !seen.has(r.receipt_id)) {
        seen.set(r.receipt_id, formatMerchantLabel(r.merchant_name, r.receipt_id.slice(0, 8)));
      }
    }
    for (const m of out.matches ?? []) {
      if (m.receipt_id && !seen.has(m.receipt_id)) {
        const merchant = formatMerchantLabel(m.merchant_name, m.receipt_id.slice(0, 8));
        seen.set(m.receipt_id, m.raw_name ? `${merchant} (${m.raw_name})` : merchant);
      }
    }
  }
  return [...seen.entries()].slice(0, 8).map(([id, label]) => ({ id, label }));
}

export default function ChatPage() {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const sentQueryRef = useRef<string | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [sessionId, setSessionId] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFailedQuestion, setLastFailedQuestion] = useState<string | null>(null);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);

  const sendQuestion = useCallback(
    async (text: string, baseHistory?: ChatMsg[], overrideSessionId?: string | null) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      setError(null);
      setLastFailedQuestion(null);
      const historyToUse = baseHistory ?? messages;
      const nextHistory: ChatMsg[] = [...historyToUse, { role: "user", content: trimmed }];
      setMessages(nextHistory);
      setInput("");
      setLoading(true);

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Jakarta";
        const activeSid = overrideSessionId === null ? undefined : (overrideSessionId ?? sessionId);
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            session_id: activeSid,
            timezone: tz,
            messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
          }),
        });
        const json = await res.json();
        if (!res.ok) {
          setError(json.error ?? `Request failed (HTTP ${res.status}).`);
          setLastFailedQuestion(trimmed);
          return;
        }
        if (json.session_id) {
          setSessionId(json.session_id);
          if (typeof window !== "undefined") {
            window.sessionStorage.setItem(SESSION_STORAGE_KEY, String(json.session_id));
          }
        }
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: json.text,
            provider: json.provider,
            mode: json.mode,
            toolInvocations: json.tool_invocations ?? [],
          },
        ]);
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") {
          return;
        }
        setError(err instanceof Error ? err.message : "Network error.");
        setLastFailedQuestion(trimmed);
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setLoading(false);
        inputRef.current?.focus();
      }
    },
    [messages, sessionId],
  );

  // Restore saved session OR run ?q=... prompt dispatched from Cmd+K
  useEffect(() => {
    const qParam = new URLSearchParams(window.location.search).get("q")?.trim();
    if (qParam && sentQueryRef.current !== qParam) {
      sentQueryRef.current = qParam;
      window.history.replaceState({}, "", "/chat");
      queueMicrotask(() => {
        void sendQuestion(qParam, [], null);
      });
      return;
    }

    const saved = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!saved) return;
    const controller = new AbortController();
    fetch(`/api/chat?session_id=${encodeURIComponent(saved)}`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) {
          window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
          return;
        }
        const json = (await res.json()) as {
          session_id: string;
          messages: Array<{ role: "user" | "assistant"; content: string; tool_invocations?: ToolInvocation[] }>;
        };
        setSessionId(json.session_id);
        setMessages(
          json.messages.map((m) => ({
            role: m.role,
            content: m.content,
            toolInvocations: m.tool_invocations ?? [],
          })),
        );
      })
      .catch(() => undefined);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, loading]);

  function startNewChat() {
    abortRef.current?.abort();
    abortRef.current = null;
    setSessionId(undefined);
    setMessages([]);
    setInput("");
    setError(null);
    setLastFailedQuestion(null);
    setLoading(false);
    window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
    inputRef.current?.focus();
  }

  function handleStop() {
    abortRef.current?.abort();
  }

  function handleRecallLast() {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === "user") {
        setInput(messages[i]!.content);
        break;
      }
    }
  }

  async function handleCopy(idx: number, content: string) {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx((curr) => (curr === idx ? null : curr)), 1500);
    } catch {
      // Ignore clipboard permission denial
    }
  }

  return (
    <div className="mx-auto flex min-h-[calc(100vh-5.5rem)] max-w-3xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Ask</h1>
          <p className="text-xs text-muted-foreground">
            English &amp; Bahasa Indonesia, grounded on verified IDR &amp; USD receipts
          </p>
        </div>
        {messages.length > 0 && (
          <Button variant="outline" size="sm" onClick={startNewChat}>
            <SquarePen className="size-3.5" aria-hidden="true" />
            New chat
          </Button>
        )}
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto rounded-xl border border-border bg-card p-4 pb-8 sm:p-5 sm:pb-8">
        {messages.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-5 py-8">
            <div className="text-center">
              <div className="mx-auto mb-2.5 flex size-9 items-center justify-center rounded-lg border border-border bg-muted/60">
                <Sparkles className="size-4 text-primary" aria-hidden="true" />
              </div>
              <h2 className="text-sm font-semibold text-foreground">Ask about your food spending</h2>
              <p className="mt-1 text-xs text-muted-foreground">
                Every number comes directly from your verified Postgres ledger.
              </p>
            </div>
            <div className="grid w-full max-w-xl grid-cols-1 gap-2 sm:grid-cols-2">
              {STARTERS.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  disabled={loading}
                  onClick={() => void sendQuestion(s.label)}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2.5 text-left text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent/55 disabled:opacity-50"
                >
                  <span>{s.label}</span>
                  <Badge variant="secondary" className="h-4 px-1.5 font-mono text-[10px]">
                    {s.tag}
                  </Badge>
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m, idx) => {
          const links = m.role === "assistant" ? extractReceiptLinks(m.toolInvocations) : [];
          return (
            <div key={idx} className={cn("flex flex-col", m.role === "user" ? "items-end" : "items-start")}>
              <div
                className={cn(
                  "max-w-[92%] rounded-xl px-4 py-2.5 text-sm",
                  m.role === "user"
                    ? "bg-primary text-primary-foreground whitespace-pre-wrap"
                    : "border border-border bg-muted/40 text-foreground",
                )}
              >
                {m.role === "user" ? m.content : <FormattedMessage content={m.content} />}
              </div>

              {m.role === "assistant" && (
                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                  {m.toolInvocations && m.toolInvocations.length > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background px-2 py-0.5">
                      <Wrench className="size-3" aria-hidden="true" />
                      Checked:{" "}
                      {[...new Set(m.toolInvocations.map((t) => TOOL_LABELS[t.toolName] ?? t.toolName))].join(", ")}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleCopy(idx, m.content)}
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    {copiedIdx === idx ? (
                      <>
                        <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy className="size-3" aria-hidden="true" /> Copy
                      </>
                    )}
                  </button>
                </div>
              )}

              {links.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {links.map((l) => (
                    <button
                      key={l.id}
                      type="button"
                      onClick={() => {
                        setPreviewId(l.id);
                        setSheetOpen(true);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary/50 hover:bg-accent/60"
                    >
                      <Receipt className="size-3 text-primary" aria-hidden="true" />
                      <span className="max-w-[200px] truncate">{l.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}

        {loading && (
          <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
            <span className="size-2 animate-pulse rounded-full bg-primary" aria-hidden="true" />
            Checking your receipts...
          </div>
        )}

        {error && (
          <Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <AlertDescription className="text-xs">{error}</AlertDescription>
            {lastFailedQuestion && (
              <Button
                variant="outline"
                size="xs"
                onClick={() => void sendQuestion(lastFailedQuestion, messages.slice(0, -1))}
              >
                <RotateCcw className="size-3" aria-hidden="true" />
                Retry
              </Button>
            )}
          </Alert>
        )}
        <div ref={bottomRef} />
      </div>

      <ChatComposer
        value={input}
        onChange={setInput}
        onSubmit={() => void sendQuestion(input)}
        onStop={handleStop}
        onRecallLast={handleRecallLast}
        loading={loading}
        inputRef={inputRef}
      />

      <ReceiptQuickSheet
        receiptId={previewId}
        open={sheetOpen && Boolean(previewId)}
        onOpenChange={setSheetOpen}
      />
    </div>
  );
}
