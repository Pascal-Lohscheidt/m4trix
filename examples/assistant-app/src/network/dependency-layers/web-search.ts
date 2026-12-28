import { DependencyLayer } from '@m4trix/core';

type SearchResult = { title: string; url: string; content: string };
type Extract = {
  pages: Array<{ url: string; content: string }>;
  failed: Array<{ url: string; error: string }>;
};

export const WebSearch = DependencyLayer.of({ name: 'WebSearch' }).define<{
  search: (query: string, signal: AbortSignal) => Promise<SearchResult[]>;
  /** The text of web pages. With a `query`, only the parts that have to do with it. */
  extract: (
    urls: ReadonlyArray<string>,
    query: string | undefined,
    signal: AbortSignal,
  ) => Promise<Extract>;
}>();

/** Searches with https://tavily.com. */
export function tavily(apiKey: string | undefined): Parameters<typeof WebSearch.make>[0] {
  async function post<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
    if (!apiKey) throw new Error('Set TAVILY_API_KEY to search the web');
    const response = await fetch(`https://api.tavily.com/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      throw new Error(`Tavily answered with ${response.status}: ${await response.text()}`);
    }
    return (await response.json()) as T;
  }

  return {
    search: async (query, signal) => {
      const { results } = await post<{ results: SearchResult[] }>('search', { query }, signal);
      return results.map(({ title, url, content }) => ({ title, url, content }));
    },
    extract: async (urls, query, signal) => {
      const { results, failed_results: failed } = await post<{
        results: Array<{ url: string; raw_content: string }>;
        failed_results: Extract['failed'];
      }>('extract', { urls, query, format: 'markdown' }, signal);
      return {
        pages: results.map(({ url, raw_content }) => ({ url, content: raw_content })),
        failed: failed.map(({ url, error }) => ({ url, error })),
      };
    },
  };
}
