import sharp from "sharp";

const BASE = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`E2E ASSERTION FAILED: ${msg}`);
}

async function makeReceiptPng(lines: string[], width = 700): Promise<Buffer> {
  const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const height = 100 + lines.length * 42;
  const textEls = lines.map(
    (l, i) => `<text x="40" y="${70 + i * 42}" font-family="DejaVu Sans, Arial, sans-serif" font-size="26" fill="#000000">${esc(l)}</text>`,
  );
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#ffffff"/>
    ${textEls.join("\n")}
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

function makeReceiptPdf(lines: string[]): Buffer {
  const escPdf = (s: string) => s.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
  const cmds = [
    "BT",
    "/F1 18 Tf",
    "48 720 Td",
    "24 TL",
    ...lines.map((l, idx) => (idx === 0 ? `(${escPdf(l)}) Tj` : `T* (${escPdf(l)}) Tj`)),
    "ET",
  ].join("\n");
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(cmds, "utf8")} >>\nstream\n${cmds}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

async function uploadBuffer(buf: Buffer, filename: string, mime: string) {
  const fd = new FormData();
  fd.set("file", new File([new Uint8Array(buf)], filename, { type: mime }));
  fd.set("timezone", "Asia/Jakarta");
  const res = await fetch(`${BASE}/api/receipts/upload`, { method: "POST", body: fd });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function waitForDone(id: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 30; i++) {
    const res = await fetch(`${BASE}/api/receipts/${id}`);
    const json = (await res.json()) as { receipt?: Record<string, unknown> };
    const status = json.receipt?.status;
    if (status === "verified" || status === "needs_review" || status === "failed") {
      return json.receipt!;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for receipt ${id} worker processing`);
}

async function main() {
  console.log(`Running Docker E2E verification against ${BASE}...`);

  // 1. Health & UI routes
  const health = await fetch(`${BASE}/api/health`);
  assert(health.status === 200, `/api/health expected 200, got ${health.status}`);
  const healthJson = (await health.json()) as { db?: string; storage?: string };
  assert(
    healthJson.db === "up" && healthJson.storage === "up",
    `/api/health expected db=up and storage=up, got ${JSON.stringify(healthJson)}`,
  );
  for (const route of ["/", "/upload", "/chat", "/receipts"]) {
    const r = await fetch(`${BASE}${route}`);
    assert(r.status === 200, `UI route ${route} expected 200, got ${r.status}`);
  }
  console.log("[PASS] Health + all 4 UI routes return HTTP 200");

  // 2. Upload hardening (415 spoofed HTML, 413 oversized)
  const spoof = await uploadBuffer(Buffer.from("<html><script>alert(1)</script></html>"), "fake.png", "image/png");
  assert(spoof.status === 415, `Spoofed HTML expected 415, got ${spoof.status}`);
  const big = await uploadBuffer(Buffer.alloc(10 * 1024 * 1024 + 1024), "big.png", "image/png");
  assert(big.status === 413, `Oversized upload expected 413, got ${big.status}`);
  console.log("[PASS] Upload guardrails reject spoofed (415) and oversized (413) payloads");

  // 3. Real PNG food receipt -> Tesseract OCR inside Docker container!
  const today = new Date().toISOString().slice(0, 10);
  const foodPng = await makeReceiptPng([
    "GrabFood Receipt",
    "Merchant: Five Guys Jakarta",
    `Date: ${today} 12:30`,
    "1x Smash Burger Rp 65.000",
    "1x French Fries Rp 25.000",
    "Subtotal Rp 90.000",
    "Delivery Fee Rp 10.000",
    "Total Rp 100.000",
    "Paid via GoPay",
  ]);
  const up1 = await uploadBuffer(foodPng, "five-guys.png", "image/png");
  assert(up1.status === 202, `Valid PNG expected 202, got ${up1.status}: ${JSON.stringify(up1.json)}`);
  const receiptId = String(up1.json.receipt_id);

  // Duplicate SHA-256 check
  const dup = await uploadBuffer(foodPng, "five-guys-copy.png", "image/png");
  assert(dup.status === 409, `Duplicate upload expected 409, got ${dup.status}`);

  const processed = await waitForDone(receiptId);
  assert(
    processed.status === "verified" || processed.status === "needs_review",
    `OCR receipt expected verified/needs_review, got ${String(processed.status)} (${String(processed.failure_reason)})`,
  );
  const imgFileRes = await fetch(`${BASE}/api/receipts/${receiptId}/file`);
  assert(
    imgFileRes.status === 200 && (imgFileRes.headers.get("content-type") ?? "").startsWith("image/") && (await imgFileRes.arrayBuffer()).byteLength > 0,
    `Original PNG /file check failed: status=${imgFileRes.status} ct=${imgFileRes.headers.get("content-type")}`,
  );
  const thumbFileRes = await fetch(`${BASE}/api/receipts/${receiptId}/file?variant=thumb`);
  assert(
    thumbFileRes.status === 200 && (thumbFileRes.headers.get("content-type") ?? "").startsWith("image/") && (await thumbFileRes.arrayBuffer()).byteLength > 0,
    `Thumbnail /file?variant=thumb check failed: status=${thumbFileRes.status} ct=${thumbFileRes.headers.get("content-type")}`,
  );
  console.log(`[PASS] In-container Tesseract OCR processed PNG (${String(processed.cv_provider)}:${String(processed.cv_model)}, status=${String(processed.status)})`);

  // 3b. Real 1-page PDF receipt -> pdftoppm + sharp + Tesseract inside Docker container!
  const foodPdf = makeReceiptPdf([
    "UberEats Receipt",
    "Merchant: Shake Shack SCBD",
    `Date: ${today} 18:15`,
    "1x Double Shack Burger $12.50",
    "1x French Fries $4.50",
    "Subtotal $17.00",
    "Delivery Fee $3.00",
    "Total $20.00",
    "Paid via Visa",
  ]);
  const upPdf = await uploadBuffer(foodPdf, "shake-shack.pdf", "application/pdf");
  assert(upPdf.status === 202, `Valid PDF expected 202, got ${upPdf.status}: ${JSON.stringify(upPdf.json)}`);
  const pdfId = String(upPdf.json.receipt_id);
  const pdfProcessed = await waitForDone(pdfId);
  assert(
    pdfProcessed.status === "verified" || pdfProcessed.status === "needs_review",
    `OCR PDF receipt expected verified/needs_review, got ${String(pdfProcessed.status)} (${String(pdfProcessed.failure_reason)})`,
  );
  const pdfFileRes = await fetch(`${BASE}/api/receipts/${pdfId}/file`);
  assert(
    pdfFileRes.status === 200 && pdfFileRes.headers.get("content-type") === "application/pdf" && (await pdfFileRes.arrayBuffer()).byteLength > 0,
    `Original PDF /file check failed: status=${pdfFileRes.status} ct=${pdfFileRes.headers.get("content-type")}`,
  );
  console.log(`[PASS] In-container pdftoppm + sharp + Tesseract OCR processed PDF (status=${String(pdfProcessed.status)})`);

  // 3c. Live HITL PATCH /api/receipts/[id] verification
  const patchRes = await fetch(`${BASE}/api/receipts/${pdfId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      merchant_name: "Shake Shack SCBD",
      platform: "ubereats",
      purchase_local_date: today,
      purchase_local_time: "18:15:00",
      currency: "USD",
      subtotal: 17,
      discount_amount: 0,
      delivery_fee: 3,
      service_fee: 0,
      tax_amount: 0,
      tip_amount: 0,
      total_amount: 20,
      payment_method: "Visa",
      approve: true,
      items: [
        {
          raw_name: "Double Shack Burger",
          canonical_name: "hamburger",
          category: "entree",
          food_tags: ["hamburger", "burger", "beef"],
          quantity: 1,
          unit_price: 12.5,
          line_total: 12.5,
          modifiers: [],
          confidence: 1,
        },
        {
          raw_name: "French Fries",
          canonical_name: "fries",
          category: "side",
          food_tags: ["fries", "potato"],
          quantity: 1,
          unit_price: 4.5,
          line_total: 4.5,
          modifiers: [],
          confidence: 1,
        },
      ],
    }),
  });
  const patchJson = (await patchRes.json()) as { receipt?: { edited_by_user?: boolean; status?: string } };
  assert(
    patchRes.status === 200 && patchJson.receipt?.edited_by_user === true && patchJson.receipt?.status === "verified",
    `HITL PATCH failed: ${patchRes.status} ${JSON.stringify(patchJson)}`,
  );
  console.log("[PASS] Live HITL PATCH set edited_by_user=true, status=verified, and re-indexed");
  await fetch(`${BASE}/api/receipts/${pdfId}`, { method: "DELETE" });

  // Non-food PNG rejection + Retry check
  const nonFoodPng = await makeReceiptPng([
    "PLN Electricity Bill",
    "Account Number 99887766",
    "Amount Due Rp 350.000",
  ]);
  const upBad = await uploadBuffer(nonFoodPng, "bill.png", "image/png");
  assert(upBad.status === 202, `Non-food upload intake expected 202, got ${upBad.status}`);
  const badRes = await waitForDone(String(upBad.json.receipt_id));
  assert(badRes.status === "failed", `Non-food image expected failed, got ${String(badRes.status)}`);
  const retryRes = await fetch(`${BASE}/api/receipts/${String(upBad.json.receipt_id)}/retry`, { method: "POST" });
  assert(retryRes.status === 202, `Retry expected 202, got ${retryRes.status}`);
  console.log("[PASS] Non-food rejection & 1-click Retry endpoint verified");

  // Clean up E2E temp uploads so seeded demo stays tidy (keep verification evidence logged)
  await fetch(`${BASE}/api/receipts/${String(upBad.json.receipt_id)}`, { method: "DELETE" });

  // 4. Verify insights & all 3 mandatory /api/chat queries
  const insRes = await fetch(`${BASE}/api/insights`);
  assert(insRes.status === 200, `/api/insights expected 200, got ${insRes.status}`);
  const q1 = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ timezone: "Asia/Jakarta", messages: [{ role: "user", content: "What food did i buy yesterday" }] }),
  });
  const j1 = (await q1.json()) as { text: string };
  assert(q1.status === 200 && j1.text.includes("Big Mac"), `Query 1 failed: ${j1.text}`);

  const q2 = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ timezone: "Asia/Jakarta", messages: [{ role: "user", content: "Give me total expenses for food on 20 June" }] }),
  });
  const j2 = (await q2.json()) as { text: string };
  assert(q2.status === 200 && j2.text.includes("IDR 62,000") && j2.text.includes("USD 28.00"), `Query 2 failed: ${j2.text}`);

  const q3 = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ timezone: "Asia/Jakarta", messages: [{ role: "user", content: "Where did i buy hamburger from last 7 day" }] }),
  });
  const j3 = (await q3.json()) as { text: string };
  assert(
    q3.status === 200 && j3.text.includes("McDonald's Sudirman") && j3.text.includes("Burger King Senayan") && !j3.text.includes("Old Smash Joint"),
    `Query 3 failed: ${j3.text}`,
  );
  console.log("[PASS] Live /api/chat answered all 3 mandatory queries accurately!");

  // Remove synthetic OCR receipt so repeated E2E runs remain idempotent
  await fetch(`${BASE}/api/receipts/${receiptId}`, { method: "DELETE" });
  console.log("ALL DOCKER E2E CHECKS PASSED.");
}

await main();
