/**
 * Vector store backed by the per-plugin memory accessor.
 *
 * The whole index is one JSON file under the plugin's memory scope. On a
 * workspace of a few hundred pages this is a few MB and loads/searches in
 * memory comfortably; it is deliberately simple. For very large workspaces
 * this is the first thing to shard (see README "Scaling").
 *
 * Layout (`INDEX_FILE`):
 *   {
 *     version, model,
 *     pages:  { [pageId]: { title, url, lastEdited, chunkCount } },
 *     chunks: [ { pageId, pageTitle, pageUrl, chunkIndex, text, embedding } ]
 *   }
 */

import type { MemoryAccessor } from '@omadia/plugin-api';

import type { NotionParent } from './client.js';

const INDEX_FILE = 'notion-index.json';
const INDEX_VERSION = 1;

export interface StoredChunk {
  readonly pageId: string;
  readonly pageTitle: string;
  readonly pageUrl: string;
  readonly chunkIndex: number;
  readonly text: string;
  readonly embedding: number[];
}

export interface PageMeta {
  readonly title: string;
  readonly url: string;
  readonly lastEdited: string;
  readonly chunkCount: number;
  /** Notion parent pointer, persisted so the indexer can re-evaluate scope
   *  for a stored page without re-fetching it. Absent on indexes written by
   *  older versions (treated as "scope unknown" → kept conservatively). */
  readonly parent?: NotionParent | null;
}

export interface IndexData {
  version: number;
  model: string;
  pages: Record<string, PageMeta>;
  chunks: StoredChunk[];
}

export interface SearchHit {
  readonly pageTitle: string;
  readonly pageUrl: string;
  readonly snippet: string;
  readonly score: number;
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
        // from different models (incomparable spaces).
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
      pageTitle: chunk.pageTitle,
      pageUrl: chunk.pageUrl,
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
