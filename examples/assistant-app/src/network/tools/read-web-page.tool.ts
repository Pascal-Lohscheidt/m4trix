import { S, Tool } from '@m4trix/core';
import { WebSearch } from '../dependency-layers/web-search.js';

/** Of longer pages the model gets the beginning. */
const MAX_LENGTH = 6000;

export const readWebPage = Tool.of({
  name: 'readWebPage',
  description:
    'Extract and read the full content of one or more web pages by URL. Use when you already have URLs and need deeper page text than search snippets.',
})
  .input(
    S.Struct({
      urls: S.Array(S.String),
      query: S.optional(
        S.String.annotate({ description: 'What you look for, to get only the parts about it' }),
      ),
    }),
  )
  .output(
    S.Struct({
      pages: S.Array(S.Struct({ url: S.String, content: S.String })),
      failed: S.Array(S.Struct({ url: S.String, error: S.String })),
    }),
  )
  .dependsOn(WebSearch)
  .define(async ({ input, layers, signal }) => {
    const { pages, failed } = await layers.WebSearch.extract(input.urls, input.query, signal);
    return {
      pages: pages.map(({ url, content }) => ({ url, content: content.slice(0, MAX_LENGTH) })),
      failed,
    };
  });
