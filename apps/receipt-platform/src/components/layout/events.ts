export const RECEIPTS_CHANGED_EVENT = "aira:receipts-changed";

export function notifyReceiptsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(RECEIPTS_CHANGED_EVENT));
  }
}
