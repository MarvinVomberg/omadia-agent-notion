import { z } from 'zod';
import type { Client } from './client.js';
import { crawlAndIndex, type EmbeddingClient, type IndexResult } from './indexer.js';
import type { SearchHit, VectorStore } from './vectorStore.js';

/**
 * Toolkit = capability → executable handler with a Zod input schema.
 * Each entry mirrors 1:1 a capability in manifest.yaml. The runtime bridges
 * these ToolDescriptors into DomainTools; this package builds no LLM client
 * and runs no tool loop of its own.
 */

export interface ToolkitOptions {
  client: Client;
  embedder: EmbeddingClient;
  store: VectorStore;
  chunkSize: number;
  defaultMaxPages: number;
  log: (...args: unknown[]) => void;
}

export interface ToolDescriptor<I, O> {
  readonly id: string;
  readonly description: string;
  readonly input: z.ZodType<I>;
  run(input: I): Promise<O>;
}

export interface Toolkit {
  readonly tools: readonly ToolDescriptor<unknown, unknown>[];
  close(): Promise<void>;
}

const semanticSearchInput = z.object({
  query: z.string().min(1).max(1000),
  top_k: z.number().int().min(1).max(20).optional(),
});

const readPageInput = z.object({
  page_id: z.string().min(1),
});

const reindexInput = z.object({
  max_pages: z.number().int().min(1).max(1000).optional(),
});

export function createToolkit(opts: ToolkitOptions): Toolkit {
  const semanticSearch: ToolDescriptor<z.infer<typeof semanticSearchInput>, SearchHit[]> = {
    id: 'notion_semantic_search',
    description:
      'Findet die relevantesten Abschnitte im indexierten Notion-Workspace per Embedding-Ähnlichkeit.',
    input: semanticSearchInput,
    async run({ query, top_k }) {
      opts.log('tool:notion_semantic_search', { query, top_k });
      const queryEmbedding = await opts.embedder.embed(query);
      return opts.store.search(queryEmbedding, top_k ?? 6);
    },
  };

  const readPage: ToolDescriptor<
    z.infer<typeof readPageInput>,
    { pageId: string; markdown: string; truncated: boolean }
  > = {
    id: 'read_notion_page',
    description: 'Lädt den vollständigen Inhalt einer Notion-Seite als Markdown.',
    input: readPageInput,
    async run({ page_id }) {
      opts.log('tool:read_notion_page', { page_id });
      const { markdown, truncated } = await opts.client.pageMarkdown(page_id);
      return { pageId: page_id, markdown, truncated };
    },
  };

  const reindex: ToolDescriptor<z.infer<typeof reindexInput>, IndexResult> = {
    id: 'reindex_notion',
    description:
      'Crawlt den Workspace und aktualisiert den Embedding-Index inkrementell.',
    input: reindexInput,
    async run({ max_pages }) {
      opts.log('tool:reindex_notion', { max_pages });
      const controller = new AbortController();
      return crawlAndIndex({
        client: opts.client,
        embedder: opts.embedder,
        store: opts.store,
        chunkSize: opts.chunkSize,
        maxPages: max_pages ?? opts.defaultMaxPages,
        signal: controller.signal,
        log: opts.log,
        now: Date.now(),
      });
    },
  };

  const tools = [semanticSearch, readPage, reindex] as unknown as readonly ToolDescriptor<
    unknown,
    unknown
  >[];

  return {
    tools,
    async close() {
      await opts.client.dispose();
    },
  };
}
