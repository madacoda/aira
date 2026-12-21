import { createEmbedder } from "../src/lib/cv/embeddings";
import { closePool, getPool } from "../src/lib/db";
import { PgReceiptRepository } from "../src/lib/db/repository";

async function main() {
  const pool = getPool();
  const repo = new PgReceiptRepository(pool);
  const embedder = createEmbedder();
  let updated = 0;

  try {
    while (true) {
      const rows = await repo.listItemsNeedingEmbedding(embedder.modelName, 64);
      if (rows.length === 0) break;
      const vectors = await embedder.embed(rows.map((r) => r.search_text));
      await repo.updateItemEmbeddings(
        rows.map((r, idx) => ({
          id: r.id,
          model: embedder.modelName,
          vector: vectors[idx]!,
        })),
      );
      updated += rows.length;
    }
    console.log(JSON.stringify({ msg: "reindex complete", model: embedder.modelName, updated }));
  } finally {
    await closePool();
  }
}

await main();
