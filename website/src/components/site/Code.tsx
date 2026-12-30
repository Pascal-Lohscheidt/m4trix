import { Fragment } from 'react';
import { type CodeToken, codeLines } from '@/lib/site/highlight';

/** `//~ word | message` under a line shows the message of the compiler, and underlines the word. */
const ERROR = /^\/\/~ ([\w-]+) \| (.*)$/;

const SIGN_CLASS: Record<string, string> = { '+': 'add', '-': 'del' };

/**
 * Highlighted code. With `diff`, every line starts with `+`, `-` or a space.
 */
export async function Code({
  children,
  lang = 'ts',
  diff = false,
  id,
  hidden,
}: {
  children: string;
  lang?: 'ts' | 'json' | 'bash';
  diff?: boolean;
  id?: string;
  hidden?: boolean;
}) {
  const source = children.replace(/^\n|\s+$/g, '');
  const rows = source.split('\n');
  const text = diff ? rows.map((row) => row.slice(1)).join('\n') : source;
  const lines = await codeLines(text, lang);

  return (
    <pre id={id} hidden={hidden} className={diff ? 'code diffed' : 'code'}>
      <code>
        {lines.map((tokens, i) => {
          const key = `${i}${rows[i]}`;
          const error = ERROR.exec(plain(tokens));
          if (error) {
            return (
              <span key={key} className="l err">
                {error[2]}
              </span>
            );
          }
          const wrong = ERROR.exec(plain(lines[i + 1] ?? []))?.[1];
          const sign = diff ? SIGN_CLASS[rows[i]?.[0] ?? ''] : undefined;
          return (
            <span key={key} className={['l', sign, wrong && 'wrong'].filter(Boolean).join(' ')}>
              {tokens.length ? <Tokens tokens={tokens} wrong={wrong} /> : ' '}
            </span>
          );
        })}
      </code>
    </pre>
  );
}

const plain = (tokens: CodeToken[]) => tokens.map((token) => token.text).join('');

function Tokens({ tokens, wrong }: { tokens: CodeToken[]; wrong?: string }) {
  return tokens.map(({ at, text, kind }) => {
    const content = wrong ? <Underlined text={text} word={wrong} /> : text;
    return <Fragment key={at}>{kind ? <span className={kind}>{content}</span> : content}</Fragment>;
  });
}

function Underlined({ text, word }: { text: string; word: string }) {
  const at = text.search(new RegExp(`(?<![\\w-])${word}(?![\\w-])`));
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <u>{word}</u>
      {text.slice(at + word.length)}
    </>
  );
}
