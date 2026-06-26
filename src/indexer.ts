/**
 * Crawl → scope-filter → chunk → embed → store. Incremental: a page is
 * re-embedded only when its `last_edited_time` changed since the last run.
 *
 * Deletion reconciliation is the subtle part. "Not seen this crawl = deleted"
 * is only valid for a COMPLETE crawl. So:
 *   - complete crawl  → index entries absent from this run are dropped
 *     (genuinely deleted, or now out of scope);
 *   - incomplete crawl (capped by maxPages, or aborted) → pages we didn't
 *     visit are carried over verbatim, so a partial run never loses data.
 * Pages we DID enumerate but excluded (scope) are dropped either way.
 *
 * Runs inside the cron job and the `reindex_notion` tool, never in activate()
 * (a full crawl exceeds the 10s budget). Respects the AbortSignal so
 * deactivate / timeout cancels mid-crawl without dropping the index.
 */

import { chunkMarkdown } from './chunker.js';
import type { Client, NotionPageRef } from './client.js';
import type { ScopeFilter } from './scope.js';
import type { IndexData, StoredChunk, VectorStore } from './vectorStore.js';

/** Minimal mirror of the kernel `embeddingClient` service (provided by
 *  `@omadia/embeddings`, consumed via ctx.services.get('embeddingClient')). */
export interface EmbeddingClient {
  embed(text: string): Promise<number[]>;
}

export interface IndexResult {
  pagesIndexed: number;
  pagesSkipped: number;
  pagesRemoved: number;
  chunks: number;
  durationMs: number;
}

export async function crawlAndIndex(opts: {
  client: Client;
  embedder: EmbeddingClient;
  store: VectorStore;
  scope: ScopeFilter;
  chunkSize: number;
  maxPages: number;
  signal: AbortSignal;
  log: (...args: unknown[]) => void;
  now: number;
}): Promise<IndexResult> {
  const { client, embedder, store, scope, chunkSize, maxPages, signal, log, now } = opts;

  const index = await store.load();
  const { pages, truncated } = await client.listAllPages({ maxPages, signal });

  // Every page id we enumerated this run (before scope filtering). Used to
  // distinguish "saw it but excluded/deleted" from "never visited (beyond cap)".
  const enumerated = new Set<string>(pages.map((p) => p.id));

  let pagesIndexed = 0;
  let pagesSkipped = 0;
  const keptChunks: StoredChunk[] = [];
  const freshChunks: StoredChunk[] = [];
  const nextPages: IndexData['pages'] = {};

  const carryChunks = (pageId: string): void => {
    for (const c of index.chunks) {
      if (c.pageId === pageId) keptChunks.push(c);
    }
  };

  for (const page of pages) {
    if (signal.aborted) break;
    if (!(await scope.included(page))) continue;

    const prev = index.pages[page.id];
    // Skip re-embedding when Notion's lastEdited is not newer than what we
    // already have (equal or older → no change worth re-embedding).
    if (prev && prev.chunkCount > 0 && page.lastEdited <= prev.lastEdited) {
      carryChunks(page.id);
      nextPages[page.id] = { ...prev, parent: page.parent };
      pagesSkipped++;
      continue;
    }

    try {
      const { markdown } = await client.pageMarkdown(page.id, signal);
      const pieces = chunkMarkdown(markdown, chunkSize);
      let count = 0;
      for (const text of pieces) {
        if (signal.aborted) break;
        // The title is prepended only to enrich the EMBEDDING; it is not stored.
        const embedding = await embedder.embed(`${page.title}\n\n${text}`);
        freshChunks.push({ pageId: page.id, text, embedding });
        count++;
      }
      nextPages[page.id] = {
        lastEdited: page.lastEdited,
        chunkCount: count,
        parent: page.parent,
      };
      pagesIndexed++;
    } catch (err) {
      log('notion-index: page failed (kept previous if any)', {
        pageId: page.id,
        err: String(err),
      });
      // Preserve prior chunks so one failure doesn't drop a page.
      if (prev) {
        carryChunks(page.id);
        nextPages[page.id] = { ...prev, parent: page.parent };
      }
    }
  }

  // Reconcile leftovers: index entries not (re)written above.
  const complete = !truncated && !signal.aborted;
  for (const [id, meta] of Object.entries(index.pages)) {
    if (nextPages[id]) continue; // already handled this run
    if (enumerated.has(id)) continue; // enumerated but excluded/failed → drop
    if (complete) continue; // not present in a full crawl → deleted → drop
    // Incomplete crawl: this page wasn't enumerated (beyond cap / aborted).
    // Keep it ONLY if it is still in scope under the CURRENT config — so a
    // narrowed scope (root removed / exclude added) prunes orphaned content
    // even when the page isn't re-enumerated. Legacy entries without a stored
    // parent can't be re-scoped here, so keep them (a full crawl prunes later).
    if (meta.parent !== undefined) {
      // Scope only reads id + parent; title/url are unused here.
      const ref: NotionPageRef = {
        id,
        title: '',
        url: '',
        lastEdited: meta.lastEdited,
        parent: meta.parent,
      };
      if (!(await scope.included(ref))) continue; // out of scope now → drop
    }
    nextPages[id] = meta;
    carryChunks(id);
  }

  const beforePages = Object.keys(index.pages).length;
  const pagesRemoved = Math.max(0, beforePages - Object.keys(nextPages).length);

  const merged: IndexData = {
    version: index.version,
    model: index.model,
    pages: nextPages,
    chunks: [...keptChunks, ...freshChunks],
  };
  await store.save(merged);

  return {
    pagesIndexed,
    pagesSkipped,
    pagesRemoved,
    chunks: merged.chunks.length,
    durationMs: Date.now() - now,
  };
}
