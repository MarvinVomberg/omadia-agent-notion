/**
 * Crawl → chunk → embed → store. Incremental: a page is re-embedded only
 * when its `last_edited_time` changed since the last run; pages that
 * disappeared from the workspace are dropped from the index.
 *
 * Runs inside a cron job (and the `reindex_notion` tool), NOT in activate()
 * — a full crawl exceeds the 10s activate budget. Respects the supplied
 * AbortSignal so deactivate / timeout cancels mid-crawl cleanly.
 */

import { chunkMarkdown } from './chunker.js';
import type { Client } from './client.js';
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
  chunkSize: number;
  maxPages: number;
  signal: AbortSignal;
  log: (...args: unknown[]) => void;
  now: number;
}): Promise<IndexResult> {
  const { client, embedder, store, chunkSize, maxPages, signal, log, now } = opts;

  const index = await store.load();
  const pages = await client.listAllPages({ maxPages, signal });
  const seen = new Set<string>();

  let pagesIndexed = 0;
  let pagesSkipped = 0;

  // Chunks for pages we keep unchanged, carried over verbatim.
  const keptChunks: StoredChunk[] = [];
  const freshChunks: StoredChunk[] = [];
  const nextPages: IndexData['pages'] = {};

  for (const page of pages) {
    if (signal.aborted) break;
    seen.add(page.id);

    const prev = index.pages[page.id];
    if (prev && prev.lastEdited === page.lastEdited && prev.chunkCount > 0) {
      // Unchanged — keep existing chunks for this page.
      for (const c of index.chunks) {
        if (c.pageId === page.id) keptChunks.push(c);
      }
      nextPages[page.id] = prev;
      pagesSkipped++;
      continue;
    }

    try {
      const { markdown } = await client.pageMarkdown(page.id, signal);
      const pieces = chunkMarkdown(markdown, chunkSize);
      let chunkIndex = 0;
      for (const text of pieces) {
        if (signal.aborted) break;
        const embedding = await embedder.embed(`${page.title}\n\n${text}`);
        freshChunks.push({
          pageId: page.id,
          pageTitle: page.title,
          pageUrl: page.url,
          chunkIndex: chunkIndex++,
          text,
          embedding,
        });
      }
      nextPages[page.id] = {
        title: page.title,
        url: page.url,
        lastEdited: page.lastEdited,
        chunkCount: chunkIndex,
      };
      pagesIndexed++;
    } catch (err) {
      log('notion-index: page failed (kept previous if any)', {
        pageId: page.id,
        err: String(err),
      });
      // Preserve prior chunks for this page so one failure doesn't drop it.
      if (prev) {
        for (const c of index.chunks) {
          if (c.pageId === page.id) keptChunks.push(c);
        }
        nextPages[page.id] = prev;
      }
    }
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
