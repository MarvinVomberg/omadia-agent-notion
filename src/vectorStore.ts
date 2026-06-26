/**
 * Vector store backed by the per-plugin memory accessor.
 *
 * The whole index is one JSON file under the plugin's memory scope. Kept lean:
 * per chunk we store ONLY the embedded content + its vector + the page id; no
 * redundant per-chunk navigation (title/url/chunkIndex). Per page we keep just
 * what's needed to drive incremental updates and scope pruning: `lastEdited`
 * (skip re-embedding when Notion's value isn't newer), `parent` (re-evaluate
 * scope without re-fetching), and `chunkCount`.
 *
 * NOTE: the dominant size is the embedding vector itself (768 floats as JSON),
 * not the metadata — for real shrinkage encode vectors as base64 Float32 or
 * move to pgvector (see README "Scaling").
 *
 * Layout (`INDEX_FILE`):
 *   {
 *     version, model,
 *     pages:  { [pageId]: { lastEdited, parent?, chunkCount } },
 *     chunks: [ { pageId, text, embedding } ]
 *   }
 */

import type { MemoryAccessor } from '@omadia/plugin-api';

import type { NotionParent } from './client.js';

const INDEX_FILE = 'notion-index.json';
// v2: lean schema (dropped per-chunk pageTitle/pageUrl/chunkIndex and per-page
// title/url). Bumping forces a clean rebuild of any v1 index.
const INDEX_VERSION = 2;

export interface StoredChunk {
  readonly pageId: string;
  readonly text: string;
  readonly embedding: number[];
}

export interface PageMeta {
  readonly lastEdited: string;
  readonly chunkCount: number;
  /** Notion parent pointer, persisted so the indexer can re-evaluate scope
   *  for a stored page without re-fetching it. Absent on legacy entries. */
  readonly parent?: NotionParent | null;
}

export interface IndexData {
  version: number;
  model: string;
  pages: Record<string, PageMeta>;
  chunks: StoredChunk[];
}

export interface SearchHit {
  readonly pageId: string;
  /** Derived from the page id (notion.so/<id>) — not stored. */
  readonly url: string;
  readonly snippet: string;
  readonly score: number;
}

/** Notion page URL from a page id (works dashed or bare). */
export function notionUrl(pageId: string): string {
  return `https://www.notion.so/${pageId.replace(/-/g, '')}`;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function emptyIndex(model: string): IndexData {
  return { version: INDEX_VERSION, model, pages: {}, chunks: [] };
}

export interface VectorStore {
  load(): Promise<IndexData>;
  save(data: IndexData): Promise<void>;
  search(queryEmbedding: number[], topK: number): Promise<SearchHit[]>;
  stats(): Promise<{ pages: number; chunks: number }>;
}

export function createVectorStore(opts: {
  memory: MemoryAccessor;
  model: string;
  log: (...args: unknown[]) => void;
}): VectorStore {
  async function load(): Promise<IndexData> {
    if (!(await opts.memory.exists(INDEX_FILE))) return emptyIndex(opts.model);
    try {
      const raw = await opts.memory.readFile(INDEX_FILE);
      const parsed = JSON.parse(raw) as Partial<IndexData>;
      if (parsed.version !== INDEX_VERSION || parsed.model !== opts.model) {
        // Schema or embedding-model changed — discard rather than mix vectors
        // from different models (incomparable spaces) or shapes.
        opts.log('notion-index: incompatible index discarded', {
          haveVersion: parsed.version,
          haveModel: parsed.model,
        });
        return emptyIndex(opts.model);
      }
      return {
        version: INDEX_VERSION,
        model: opts.model,
        pages: parsed.pages ?? {},
        chunks: parsed.chunks ?? [],
      };
    } catch (err) {
      opts.log('notion-index: load failed, starting empty', { err: String(err) });
      return emptyIndex(opts.model);
    }
  }

  async function save(data: IndexData): Promise<void> {
    await opts.memory.writeFile(INDEX_FILE, JSON.stringify(data));
  }

  async function search(queryEmbedding: number[], topK: number): Promise<SearchHit[]> {
    const data = await load();
    const scored = data.chunks.map((chunk) => ({
      chunk,
      score: cosineSimilarity(queryEmbedding, chunk.embedding),
    }));
    scored.sort((x, y) => y.score - x.score);
    return scored.slice(0, topK).map(({ chunk, score }) => ({
      pageId: chunk.pageId,
      url: notionUrl(chunk.pageId),
      snippet: chunk.text.length > 600 ? `${chunk.text.slice(0, 600)}…` : chunk.text,
      score: Number(score.toFixed(4)),
    }));
  }

  async function stats(): Promise<{ pages: number; chunks: number }> {
    const data = await load();
    return { pages: Object.keys(data.pages).length, chunks: data.chunks.length };
  }

  return { load, save, search, stats };
}
