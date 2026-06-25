import { createClient } from './client.js';
import { crawlAndIndex, type EmbeddingClient } from './indexer.js';
import { createToolkit, type Toolkit } from './toolkit.js';
import type { PluginContext } from '@omadia/plugin-api';
import { createVectorStore } from './vectorStore.js';

export const AGENT_ID = '@omadia/agent-notion' as const;

const DEFAULT_REINDEX_CRON = '0 */6 * * *';
const DEFAULT_MAX_PAGES = 200;
const DEFAULT_CHUNK_SIZE = 1500;
const DEFAULT_TIMEOUT_MS = 20_000;
// Vectors are only comparable within one embedding model. The kernel
// `embeddingClient` doesn't expose its model name, so we tag the index with
// a stable label; bumping it forces a clean re-index after a model swap.
const EMBEDDING_INDEX_MODEL = 'kernel-embeddingClient-v1';

export interface AgentHandle {
  readonly toolkit: Toolkit;
  close(): Promise<void>;
}

export async function activate(ctx: PluginContext): Promise<AgentHandle> {
  ctx.log('activating');

  if (!ctx.http) {
    throw new Error(
      'agent-notion: ctx.http missing — manifest must declare permissions.network.outbound (api.notion.com)',
    );
  }
  if (!ctx.memory) {
    throw new Error(
      'agent-notion: ctx.memory missing — manifest must declare permissions.memory + depends_on @omadia/memory',
    );
  }

  const embedder = ctx.services.get<EmbeddingClient>('embeddingClient');
  if (!embedder) {
    throw new Error(
      "agent-notion: 'embeddingClient' service unavailable — install/configure @omadia/embeddings (manifest requires embeddingClient@^1)",
    );
  }

  const token = await ctx.secrets.require('notion_api_token');
  const timeoutMs = ctx.config.get<number>('request_timeout_ms') ?? DEFAULT_TIMEOUT_MS;
  const chunkSize = ctx.config.get<number>('chunk_size') ?? DEFAULT_CHUNK_SIZE;
  const maxPages = ctx.config.get<number>('crawl_max_pages') ?? DEFAULT_MAX_PAGES;
  const cron = ctx.config.get<string>('reindex_cron') ?? DEFAULT_REINDEX_CRON;

  const httpFetch = ctx.http.fetch.bind(ctx.http);
  const client = createClient({ fetchImpl: httpFetch, token, timeoutMs, log: ctx.log });

  // Self-test: one cheap GET. NOT a crawl (10s activate budget).
  await client.ping();
  ctx.log('self-test ok');

  const store = createVectorStore({ memory: ctx.memory, model: EMBEDDING_INDEX_MODEL, log: ctx.log });

  const toolkit = createToolkit({
    client,
    embedder,
    store,
    chunkSize,
    defaultMaxPages: maxPages,
    log: ctx.log,
  });

  const disposeJob = ctx.jobs.register(
    { name: 'notion-reindex', schedule: { cron }, timeoutMs: 120_000, overlap: 'skip' },
    async (signal) => {
      const result = await crawlAndIndex({
        client,
        embedder,
        store,
        chunkSize,
        maxPages,
        signal,
        log: ctx.log,
        now: Date.now(),
      });
      ctx.log('notion-reindex done', result);
    },
  );

  const { pages, chunks } = await store.stats();
  if (chunks === 0) {
    ctx.status.report({
      state: 'needs_action',
      title: 'Index leer',
      detail: 'Workspace noch nicht indexiert — "reindex_notion" anstoßen oder den Cron abwarten.',
    });
  } else {
    ctx.status.report({ state: 'ok', title: 'Indexiert', detail: `${pages} Seiten, ${chunks} Chunks.` });
  }

  ctx.log('ready', { pages, chunks });

  return {
    toolkit,
    async close() {
      ctx.log('deactivating');
      disposeJob();
      await toolkit.close();
    },
  };
}

export default { AGENT_ID, activate };
