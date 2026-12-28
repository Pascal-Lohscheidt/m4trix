import { S, Tool } from '@m4trix/core';
import { WebSearch } from '../dependency-layers/web-search.js';

export const webSearch = Tool.of({
  name: 'webSearch',
  description:
    'Search the web for up-to-date information. Returns titles, URLs, and query-relevant content snippets per result.',
})
  .input(S.Struct({ query: S.String.annotate({ description: 'What to search for' }) }))
  .output(
    S.Struct({
      results: S.Array(S.Struct({ title: S.String, url: S.String, content: S.String })),
    }),
  )
  .dependsOn(WebSearch)
  .define(async ({ input, layers, signal }) => ({
    results: await layers.WebSearch.search(input.query, signal),
  }));
