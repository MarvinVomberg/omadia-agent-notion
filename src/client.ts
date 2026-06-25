/**
 * Notion Knowledge Agent — Notion REST client
 *
 * Pure business logic against the Notion REST API. No LLM/Zod code here
 * (that lives in toolkit.ts). All egress goes through the injected
 * `fetchImpl` (ctx.http.fetch) so the kernel's outbound allow-list + SSRF
 * guard apply.
 *
 * Notion specifics handled here:
 *   - `Notion-Version: 2026-03-11` header (data-sources model + page markdown).
 *   - `/v1/search` matches TITLES only — used to enumerate pages, NOT to find
 *     content by meaning (that's the embedding index's job).
 *   - `GET /v1/pages/{id}/markdown` returns ready-to-chunk Markdown in one
 *     call; `truncated`/`unknown_block_ids` are followed up automatically.
 *   - Rate limit: ~3 req/s per connection; 429 carries `Retry-After`. We pace
 *     conservatively because the plugin HTTP accessor also caps 60 req/min.
 */

const NOTION_BASE = 'https://api.notion.com/v1';
const NOTION_VERSION = '2026-03-11';
const MIN_REQUEST_INTERVAL_MS = 400; // ~2.5 req/s, under Notion's 3 req/s
const MAX_RETRIES = 4;

export type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

export interface ClientOptions {
  fetchImpl: FetchImpl;
  token: string;
  timeoutMs: number;
  log: (...args: unknown[]) => void;
}

export interface NotionPageRef {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly lastEdited: string;
}

export interface PageMarkdown {
  readonly markdown: string;
  readonly truncated: boolean;
}

export interface Client {
  /** Self-test: cheap GET that validates the token. */
  ping(): Promise<void>;
  /** Enumerate every page the integration can see (title-search, paginated). */
  listAllPages(opts: { maxPages: number; signal?: AbortSignal }): Promise<NotionPageRef[]>;
  /** Fetch a page rendered as Markdown, following truncation. */
  pageMarkdown(pageId: string, signal?: AbortSignal): Promise<PageMarkdown>;
  dispose(): Promise<void>;
}

interface NotionRichText {
  readonly plain_text?: string;
}

interface NotionProperty {
  readonly type?: string;
  readonly title?: NotionRichText[];
}

interface NotionSearchResult {
  readonly id: string;
  readonly object: string;
  readonly url?: string;
  readonly last_edited_time?: string;
  readonly properties?: Record<string, NotionProperty>;
}

interface NotionSearchResponse {
  readonly results: NotionSearchResult[];
  readonly has_more: boolean;
  readonly next_cursor: string | null;
}

interface NotionMarkdownResponse {
  readonly page_markdown?: string;
  readonly markdown?: string;
  readonly truncated?: boolean;
  readonly unknown_block_ids?: string[];
}

function extractTitle(result: NotionSearchResult): string {
  const props = result.properties ?? {};
  for (const prop of Object.values(props)) {
    if (prop?.type === 'title' && Array.isArray(prop.title)) {
      const text = prop.title.map((t) => t.plain_text ?? '').join('').trim();
      if (text) return text;
    }
  }
  return 'Untitled';
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveSleep, rejectSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    if (signal) {
      const onAbort = (): void => {
        clearTimeout(timer);
        rejectSleep(new Error('aborted'));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function createClient(opts: ClientOptions): Client {
  const baseHeaders: Record<string, string> = {
    Authorization: `Bearer ${opts.token}`,
    'Notion-Version': NOTION_VERSION,
    Accept: 'application/json',
  };

  let lastRequestAt = 0;

  async function pace(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    const wait = MIN_REQUEST_INTERVAL_MS - (now - lastRequestAt);
    if (wait > 0) await sleep(wait, signal);
    lastRequestAt = Date.now();
  }

  async function request<T>(
    path: string,
    init: RequestInit = {},
    signal?: AbortSignal,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await pace(signal);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
      const onOuterAbort = (): void => controller.abort();
      if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });

      try {
        const res = await opts.fetchImpl(`${NOTION_BASE}${path}`, {
          ...init,
          headers: { ...baseHeaders, ...((init.headers as Record<string, string>) ?? {}) },
          signal: controller.signal,
        });

        if (res.status === 429 && attempt < MAX_RETRIES) {
          const retryAfter = Number(res.headers.get('Retry-After') ?? '1');
          opts.log('notion: 429 rate-limited, backing off', { retryAfter });
          await sleep(Math.max(1, retryAfter) * 1000, signal);
          continue;
        }

        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new Error(
            `notion: ${res.status} ${res.statusText} — ${body.slice(0, 300)}`,
          );
        }

        return (await res.json()) as T;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onOuterAbort);
      }
    }
  }

  return {
    async ping() {
      await request<unknown>('/users/me', { method: 'GET' });
    },

    async listAllPages({ maxPages, signal }) {
      const pages: NotionPageRef[] = [];
      let cursor: string | null = null;

      while (pages.length < maxPages) {
        const body: Record<string, unknown> = {
          filter: { value: 'page', property: 'object' },
          page_size: 100,
        };
        if (cursor) body.start_cursor = cursor;

        const resp = await request<NotionSearchResponse>(
          '/search',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
          signal,
        );

        for (const result of resp.results) {
          if (result.object !== 'page') continue;
          pages.push({
            id: result.id,
            title: extractTitle(result),
            url: result.url ?? '',
            lastEdited: result.last_edited_time ?? '',
          });
          if (pages.length >= maxPages) break;
        }

        if (!resp.has_more || !resp.next_cursor) break;
        cursor = resp.next_cursor;
      }

      return pages;
    },

    async pageMarkdown(pageId, signal) {
      const first = await request<NotionMarkdownResponse>(
        `/pages/${pageId}/markdown`,
        { method: 'GET' },
        signal,
      );
      let markdown = first.page_markdown ?? first.markdown ?? '';
      const truncated = first.truncated === true;

      // Large pages (~20k+ blocks) come back truncated with the missing
      // block ids; re-fetch those and append. One follow-up pass is enough
      // for the common case and keeps the request budget bounded.
      if (truncated && Array.isArray(first.unknown_block_ids)) {
        for (const blockId of first.unknown_block_ids) {
          if (signal?.aborted) break;
          try {
            const more = await request<NotionMarkdownResponse>(
              `/pages/${blockId}/markdown`,
              { method: 'GET' },
              signal,
            );
            const extra = more.page_markdown ?? more.markdown ?? '';
            if (extra) markdown += `\n\n${extra}`;
          } catch (err) {
            opts.log('notion: truncation follow-up failed', { blockId, err: String(err) });
          }
        }
      }

      return { markdown, truncated };
    },

    async dispose() {
      // No persistent sockets to close — fetchImpl is kernel-owned.
    },
  };
}
