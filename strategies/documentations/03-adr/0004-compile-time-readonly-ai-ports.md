# ADR 0004: Compile-Time Read-Only `ReceiptQueryPort` for AI Tools

- **Status:** Accepted
- **Date:** 2026-12-19

## Context
Prompt-based safety instructions (`"Do not delete receipts"`) can be bypassed by prompt injection embedded inside untrusted OCR text on uploaded receipts.

## Decision
Split repository ports by Interface Segregation Principle inside `src/lib/ports.ts`:
- `ReceiptQueryPort` (strictly read-only `SELECT` methods)
- `ReceiptMutationPort` (writes/updates/deletes)
- `JobQueuePort` (job claiming/retrying)

Inject **only `ReceiptQueryPort`** into `buildReceiptTools()` (`src/lib/ai/tools.ts`) and `runLocalToolOrchestrator()` (`src/lib/ai/local-agent.ts`).

## Consequences
- **Positive:** Even a fully compromised LLM prompt or adversarial receipt text cannot mutate or delete database rows — mutation methods do not exist on the injected interface at compile time.
- **Negative / Trade-off:** Minor interface boilerplate in `ports.ts` (well worth the hard safety guarantee).
