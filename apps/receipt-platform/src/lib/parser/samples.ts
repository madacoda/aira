import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { SampleDatasetInfo } from "./types";

const EDGE_CASE_CSV_BODY =
  "\uFEFF" +
  [
    "Order Id,Merchant,Category,Notes,Amount,Order Date,Contact Email,Status",
    'ORD-1001,"Warung Sari, ""Bunda""",Food,"Extra sambal, no ice",45000,2024-01-10,sari@warung.id,paid',
    'ORD-1002,"Kopi Senja, Kemang",Beverage,"Line 1 note',
    'Line 2 iced latte",28000,2024-02-14,info@kopisenja.id,paid',
    "ORD-1003,Bakmi GM,Food,Regular bowl,39000,2024-03-05,cs@bakmi.co.id,paid",
    "ORD-1004,Martabak Pecenongan,Dessert,  Sweet cheese  ,75000,2024-04-12,orders@pecenongan.id,paid",
    "ORD-1005,Nasi Goreng Mafia,Food,Spicy level 2,32000,2024-05-19,hello@mafia.id,paid",
    "ORD-1006,Sate Khas Senayan,Food,Chicken 10 sticks,68000,2024-06-22,care@sate.id,paid",
    "ORD-1007,Soto Betawi,Food,Coconut broth,41000,2024-07-15,admin@soto.id,paid",
    "ORD-1008,Gado Gado Boplo,Food,Peanut sauce,37000,2024-08-03,boplo@mail.id,paid",
    "ORD-1009,Sushi Tei,Food,Salmon set,125000,2024-09-11,hello@sushi.id,paid",
    "ORD-1010,HokBen,Food,Bento box,52000,2024-10-08,cs@hokben.id,paid",
    "ORD-1011,Excel Formula Test,Audit,\"=HYPERLINK(\"\"https://example.com\"\",\"\"click\"\")\",15000,2024-11-19,audit@test.id,review",
    "ORD-1012,Es Teh Manis,Beverage,Large cup,-5000,2024-12-20,dupe@example.id,refund",
    "ORD-1013,Warung Padang,Food,Rendang + egg,49000,2025-01-09,padang@mail.id,paid",
    "ORD-1014,Ramen Ya,Food,Legendary chicken,46000,2025-02-17,ramen@mail.id,paid",
    "ORD-1015,Bubble Tea,Beverage,Brown sugar,29000,2025-03-21,boba@mail.id,paid",
    "ORD-1016,Pizza Place,Food,Margherita,98000,2025-04-14,pizza@mail.id,paid",
    "ORD-1017,Burger Bros,Food,Double cheese,64000,2025-05-02,burger@mail.id,paid",
    "ORD-1018,KFC Local,Food,Two pieces,44000,2025-06-18,kfc@mail.id,paid",
    "ORD-1019,Dimsum Corner,Food,Steamed basket,38000,2025-07-23,dimsum@mail.id,paid",
    "ORD-1020,Ayam Geprek,Food,Level 3,26000,2025-08-11,geprek@mail.id,paid",
    "ORD-1021,Salad Stop,Food,Caesar wrap,71000,2025-09-09,salad@mail.id,paid",
    "ORD-1022,Taco Bell,Food,Crunchy trio,58000,2025-10-16,taco@mail.id,paid",
    "ORD-1023,Donut Shop,Dessert,Six pack,60000,2025-11-04,donut@mail.id,paid",
    "ORD-1024,Duplicate Email Row,Food,Reused email,33000,2025-12-28,dupe@example.id,paid",
    "ORD-1025,Ragged Short Row,Food,Missing trailing columns,12000",
    "ORD-1026,Ragged Long Row,Food,Extra unexpected column,22000,2026-01-12,long@mail.id,paid,EXTRA_FIELD",
    "ORD-1027,Blank Email Row,Food,,31000,2026-02-08,,paid",
    "ORD-1028,Early Year Cutoff,Food,Partial 2026 row,40000,2026-03-15,cutoff@mail.id,paid",
  ].join("\r\n") + "\r\n";

function resolveRepoSheet(filename: string): string | null {
  const candidates = [
    path.resolve(/*turbopackIgnore: true*/ process.cwd(), "../../strategies/files/sheets", filename),
    path.resolve(/*turbopackIgnore: true*/ process.cwd(), "strategies/files/sheets", filename),
    path.resolve(/*turbopackIgnore: true*/ process.cwd(), "../..", filename),
  ];
  for (const candidate of candidates) {
    if (existsSync(/*turbopackIgnore: true*/ candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolveCustomers100kPath(): string | null {
  return resolveRepoSheet("customers-100000.csv");
}

export function resolveCustomers2mZipPath(): string | null {
  return resolveRepoSheet("customers-2000000.zip");
}

export function resolveSampleFilePath(
  sampleId: "customers-100k" | "customers-2m-zip",
): { filePath: string; fileName: string; sizeBytes: number } | null {
  const resolved =
    sampleId === "customers-100k" ? resolveCustomers100kPath() : resolveCustomers2mZipPath();
  if (!resolved) return null;
  const sizeBytes = statSync(/*turbopackIgnore: true*/ resolved).size;
  return {
    filePath: resolved,
    fileName: sampleId === "customers-100k" ? "customers-100000.csv" : "customers-2000000.zip",
    sizeBytes,
  };
}

export function listAvailableSamples(): SampleDatasetInfo[] {
  const customersPath = resolveCustomers100kPath();
  const customersSize = customersPath ? statSync(/*turbopackIgnore: true*/ customersPath).size : 0;
  const zip2mPath = resolveCustomers2mZipPath();
  const zip2mSize = zip2mPath ? statSync(/*turbopackIgnore: true*/ zip2mPath).size : 0;
  const edgeBytes = Buffer.byteLength(EDGE_CASE_CSV_BODY, "utf8");

  return [
    {
      id: "customers-100k",
      label: "Customers 100k",
      description: "100,000 rows (17.3 MB) with quoted commas, skewed countries, and a partial 2022 year.",
      fileName: "customers-100000.csv",
      sizeBytes: customersSize,
      available: Boolean(customersPath),
    },
    {
      id: "customers-2m-zip",
      label: "Customers 2M (ZIP)",
      description: "2,000,000 rows inside a BZip2 ZIP (349 MB unpacked), streamed directly in low memory.",
      fileName: "customers-2000000.zip",
      sizeBytes: zip2mSize,
      available: Boolean(zip2mPath),
    },
    {
      id: "edge-cases",
      label: "Edge-case Stress CSV",
      description: "BOM header, escaped quotes, multiline note, formula trigger, extra spaces, and ragged rows.",
      fileName: "edge-cases-stress.csv",
      sizeBytes: edgeBytes,
      available: true,
    },
  ];
}

export function openSampleStream(
  sampleId: "customers-100k" | "edge-cases",
): { stream: ReadableStream<Uint8Array>; fileName: string; sizeBytes: number } | null {
  if (sampleId === "edge-cases") {
    const encoded = new TextEncoder().encode(EDGE_CASE_CSV_BODY);
    return {
      fileName: "edge-cases-stress.csv",
      sizeBytes: encoded.byteLength,
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoded);
          controller.close();
        },
      }),
    };
  }

  const customersPath = resolveCustomers100kPath();
  if (!customersPath) return null;
  const sizeBytes = statSync(/*turbopackIgnore: true*/ customersPath).size;
  const nodeStream = createReadStream(/*turbopackIgnore: true*/ customersPath, { highWaterMark: 64 * 1024 });
  return {
    fileName: "customers-100000.csv",
    sizeBytes,
    stream: Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>,
  };
}
