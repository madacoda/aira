"use client";

import { useRef } from "react";
import { ArrowUp, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

interface ChatComposerProps {
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  onStop?: () => void;
  onRecallLast?: () => void;
  loading: boolean;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
}

export function ChatComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  onRecallLast,
  loading,
  inputRef,
}: ChatComposerProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const canSend = !loading && value.trim().length > 0;

  // IME-safe Enter-to-submit (modern-web-guidance: ime-safe-enter-submit)
  function handleKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        return;
      }
      formRef.current?.requestSubmit();
      return;
    }

    if (event.key === "ArrowUp" && !value && onRecallLast) {
      event.preventDefault();
      onRecallLast();
    }
  }

  return (
    <div className="sticky bottom-0 -mx-1 bg-background px-1 pt-3 pb-1">
      <form
        ref={formRef}
        onSubmit={(e) => {
          e.preventDefault();
          if (canSend) onSubmit();
        }}
      >
        <InputGroup className="h-auto flex-col items-stretch rounded-2xl border-border/90 bg-card shadow-xs transition-shadow focus-within:border-primary/50 focus-within:shadow-sm has-[[data-slot=input-group-control]:focus-visible]:border-primary/55 has-[[data-slot=input-group-control]:focus-visible]:ring-3 has-[[data-slot=input-group-control]:focus-visible]:ring-primary/15">
          <label htmlFor="chat-input" className="visually-hidden">
            Ask about your food receipts
          </label>
          <InputGroupTextarea
            ref={inputRef}
            id="chat-input"
            rows={1}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Ask in English or Bahasa Indonesia..."
            className="h-auto max-h-[180px] min-h-[44px] w-full overflow-y-auto px-4 pt-3 pb-1.5 text-sm leading-relaxed placeholder:text-muted-foreground/80"
          />

          <InputGroupAddon
            align="block-end"
            className="flex w-full items-center justify-between gap-2 px-3 pt-1 pb-2.5"
          >
            <div className="flex items-center gap-2">
              <span className="hidden items-center gap-2 text-[11px] text-muted-foreground/85 sm:inline-flex">
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-border bg-muted/70 px-1 py-0.5 font-mono text-[10px] leading-none">
                    ↵
                  </kbd>
                  send
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-border bg-muted/70 px-1 py-0.5 font-mono text-[10px] leading-none">
                    ⇧↵
                  </kbd>
                  new line
                </span>
              </span>

              {value.length > 0 && !loading && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    onChange("");
                    inputRef?.current?.focus();
                  }}
                  className="text-[11px] text-muted-foreground hover:text-foreground"
                >
                  Clear
                </Button>
              )}
            </div>

            {loading && onStop ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-sm"
                      aria-label="Stop checking"
                      onClick={onStop}
                      className="rounded-xl"
                    />
                  }
                >
                  <Square className="size-3 fill-current" aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>Stop</TooltipContent>
              </Tooltip>
            ) : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="submit"
                      size="icon-sm"
                      disabled={!canSend}
                      aria-label="Send message"
                      className="rounded-xl"
                    />
                  }
                >
                  <ArrowUp className="size-4" aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>Send (Enter)</TooltipContent>
              </Tooltip>
            )}
          </InputGroupAddon>
        </InputGroup>
      </form>

      <p className="mt-1.5 text-center text-[11px] text-muted-foreground/75">
        Grounded on verified IDR &amp; USD receipts
      </p>
    </div>
  );
}
