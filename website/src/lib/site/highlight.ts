import { createCssVariablesTheme, createHighlighter, type Highlighter } from 'shiki';

/** Server-side highlighting for the product pages: tokens with short class names, coloured in site.css. */

export interface CodeToken {
  /** Where it begins in the source. */
  at: number;
  text: string;
  kind?: string;
}

const KINDS: Record<string, string> = {
  'token-keyword': 'k',
  'token-string': 's',
  'token-string-expression': 's',
  'token-comment': 'c',
  'token-function': 'f',
  'token-constant': 'n',
  'token-parameter': 'v',
  'token-punctuation': 'p',
};

const THEME = createCssVariablesTheme({ name: 'site', variablePrefix: '--t-', fontStyle: false });

let highlighter: Promise<Highlighter> | undefined;

export async function codeLines(
  source: string,
  lang: 'ts' | 'json' | 'bash',
): Promise<CodeToken[][]> {
  highlighter ??= createHighlighter({ themes: [THEME], langs: ['ts', 'json', 'bash'] });
  const { tokens } = (await highlighter).codeToTokens(source, { lang, theme: 'site' });
  return tokens.map((line) =>
    line.map(({ content, color, offset }) => ({
      at: offset,
      text: content,
      kind: KINDS[/var\(--t-([\w-]+)\)/.exec(color ?? '')?.[1] ?? ''],
    })),
  );
}
