import type { EmbeddingPort } from "../ports";
import { getEnv, type AppEnv } from "../env";
import { FOOD_CONCEPTS } from "./food-taxonomy";

const TARGET_DIM = 768;
const CONCEPT_SLOTS_RESERVED = 128; // 32 concept slots * 4 dims each

function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) sumSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}

function fnv1a32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// ponytail: deterministic 768d concept+char-ngram embedder sourced from food-taxonomy.ts enables offline pgvector HNSW search with zero API keys.
// ceiling: concept table covers common EN+ID food families only. upgrade: set EMBEDDING_PROVIDER=ollama (nomic-embed-text or Docker Model Runner) for local open-vocabulary semantics.
export class LocalSemanticEmbedder implements EmbeddingPort {
  readonly modelName = "local-food-ontology-768-v3";
  readonly dimensions = TARGET_DIM;

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    return texts.map((raw) => {
      const vec = new Array<number>(TARGET_DIM).fill(0);
      const text = raw.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();

      let matchedConcept = false;
      // Reserve dims 0..127 for high-signal EN+ID food concept buckets (spread across 4 orthogonal dims each)
      for (const concept of FOOD_CONCEPTS) {
        if (concept.patterns.some((p) => p.test(text))) {
          matchedConcept = true;
          const base = concept.embeddingSlot * 4;
          vec[base] = (vec[base] ?? 0) + concept.embeddingWeight;
          vec[base + 1] = (vec[base + 1] ?? 0) + concept.embeddingWeight;
          vec[base + 2] = (vec[base + 2] ?? 0) + concept.embeddingWeight * 0.5;
        }
      }

      // Reserve dims 128..767 for signed char 3-gram hashing (helps fuzzy lexical overlap)
      const ngramWeight = matchedConcept ? 0.12 : 0.6;
      const padded = ` ${text} `;
      for (let i = 0; i <= padded.length - 3; i++) {
        const tri = padded.slice(i, i + 3);
        const h = fnv1a32(tri);
        const idx = CONCEPT_SLOTS_RESERVED + (h % (TARGET_DIM - CONCEPT_SLOTS_RESERVED));
        const sign = (h & 1) === 0 ? 1 : -1;
        vec[idx] = (vec[idx] ?? 0) + sign * ngramWeight;
      }

      return l2Normalize(vec);
    });
  }
}

export class LocalOpenAICompatibleEmbedder implements EmbeddingPort {
  readonly modelName: string;
  readonly dimensions: number;
  private readonly baseUrl: string;

  constructor(modelName = "nomic-embed-text", dimensions = TARGET_DIM, baseUrl = "http://host.docker.internal:11434/v1") {
    this.modelName = modelName;
    this.dimensions = dimensions;
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: this.modelName,
        input: texts,
        dimensions: this.dimensions,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Embedding API error: HTTP ${res.status}`);
    }
    const json = (await res.json()) as { data?: Array<{ embedding: number[] }> };
    if (!json.data || json.data.length !== texts.length) {
      throw new Error("Embedding API returned incomplete vectors.");
    }
    return json.data.map((d) => l2Normalize(d.embedding));
  }
}

export function createEmbedder(env: AppEnv = getEnv()): EmbeddingPort {
  if (env.EMBEDDING_PROVIDER === "ollama") {
    return new LocalOpenAICompatibleEmbedder(env.OLLAMA_EMBED_MODEL, env.EMBEDDING_DIMENSIONS, env.OLLAMA_BASE_URL);
  }
  return new LocalSemanticEmbedder();
}
