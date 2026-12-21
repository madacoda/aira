export class PayloadTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number, message?: string) {
    super(message ?? `Request body exceeds ${maxBytes} byte limit.`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export async function readBoundedBody(req: Request, maxBytes: number): Promise<Buffer> {
  const clRaw = req.headers.get("content-length");
  if (clRaw !== null) {
    const cl = Number(clRaw);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  if (!req.body) {
    return Buffer.alloc(0);
  }

  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) throw err;
    await reader.cancel().catch(() => undefined);
    throw err;
  }
}
