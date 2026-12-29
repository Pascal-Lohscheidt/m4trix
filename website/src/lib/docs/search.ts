import GithubSlugger from 'github-slugger';
import { mdxToMarkdown } from './llm';
import { scanMdx } from './mdx-lines';
import { docsHref, findTab } from './navigation';
import type { SearchRecord } from './search-core';
import { getAllPages, inlineToText } from './source';

/** One line of prose without its Markdown: list markers, quotes, and the borders of a table. */
function proseToText(line: string): string {
  if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) return '';
  const text = line.replace(/^>\s?/, '').replace(/^\s*[-*+]\s+/, '');
  const cells = /^\s*\|/.test(text) ? text.replace(/(?<!\\)\|/g, ' ').replace(/\\\|/g, '|') : text;
  return inlineToText(cells);
}

/** Searchable text of a section. Code stays as it is: people copy names from an excerpt. */
function toText(markdown: string): string {
  return scanMdx(markdown)
    .flatMap(({ kind, text }) => {
      if (kind === 'code') return [text];
      return kind === 'prose' ? [proseToText(text)] : [];
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** One record per page section (intro + every heading), anchored like the rendered page. */
export async function buildSearchRecords(): Promise<SearchRecord[]> {
  const records: SearchRecord[] = [];
  for (const page of await getAllPages()) {
    const tab = findTab(page.slug).label;
    const href = docsHref(page.slug);
    const slugger = new GithubSlugger();
    let heading: string | undefined;
    let anchor: string | undefined;
    let buffer: string[] = [];

    const flush = async () => {
      const text = toText(await mdxToMarkdown(buffer.join('\n'), page.slug));
      // The intro record is always kept so every page is findable by title.
      if (text || heading || anchor === undefined) {
        records.push({
          id: `${page.slug}#${anchor ?? ''}`,
          slug: page.slug,
          href: anchor ? `${href}#${anchor}` : href,
          tab,
          pageTitle: page.title,
          heading,
          text,
        });
      }
      buffer = [];
    };

    for (const line of scanMdx(page.body)) {
      if (line.heading) {
        await flush();
        heading = inlineToText(line.heading.raw);
        anchor = slugger.slug(heading);
        continue;
      }
      buffer.push(line.text);
    }
    await flush();
    if (page.description) {
      const intro = records.find((r) => r.id === `${page.slug}#`);
      if (intro) intro.text = `${page.description} ${intro.text}`.trim();
    }
  }
  return records;
}
