/** Search records and scoring. No Node APIs: shared by the ⌘K dialog and the MCP server. */

export interface SearchRecord {
  /** `slug#anchor`, unique. */
  id: string;
  slug: string;
  href: string;
  tab: string;
  pageTitle: string;
  /** Section heading; absent for the intro before the first heading. */
  heading?: string;
  text: string;
}

export interface SearchHit {
  record: SearchRecord;
  score: number;
}

/** Words that say nothing about a section, unless the query has no others. */
const STOP_WORDS = new Set(
  (
    'a an and are as at be by can do does for from how i if in is it its me my not of on or so ' +
    'that the there this to was what when where which who why will with you your'
  ).split(' '),
);

/** `deploying`, `deployed` and `deploys` look for `deploy`: a match is where a word begins with it. */
function stem(word: string): string {
  return /^[a-z]{6,}$/.test(word) ? word.replace(/(ing|ed|es|s)$/, '') : word;
}

function terms(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9@._:-]+/)
    .map((t) => t.replace(/^[._:-]+|[._:-]+$/g, ''))
    .filter((t) => t.length > 1);
  const telling = words.filter((t) => !STOP_WORDS.has(t));
  return [...new Set((telling.length ? telling : words).map(stem))];
}

const isWordChar = (char: string | undefined) => char !== undefined && /[a-z0-9]/.test(char);

/** What a match in the middle of a word counts: `limit` in `delimiter`, `endpoint` in `chatEndpoint`. */
const INNER_MATCH = 0.2;

/** How often a word of `haystack` begins with `needle`, up to ten times. */
function count(haystack: string, needle: string): number {
  let n = 0;
  let inner = 0;
  for (let i = haystack.indexOf(needle); i !== -1 && n < 10; ) {
    if (isWordChar(haystack[i - 1])) inner = INNER_MATCH;
    else n++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n || inner;
}

/** What a search looks at, in lower case. Made once for each record. */
interface Fields {
  title: string;
  /** The heading of the section; for the intro of a page, its title. */
  heading: string;
  text: string;
  /** Pages about changes rank below those that say how something works. */
  weight: number;
}
const fieldsOf = new WeakMap<SearchRecord, Fields>();

function toFields(record: SearchRecord): Fields {
  let fields = fieldsOf.get(record);
  if (!fields) {
    fields = {
      title: record.pageTitle.toLowerCase(),
      heading: (record.heading ?? record.pageTitle).toLowerCase(),
      text: record.text.toLowerCase(),
      weight: /(changelog|migrations|whats-new)$/.test(record.slug) ? 0.6 : 1,
    };
    fieldsOf.set(record, fields);
  }
  return fields;
}

/**
 * Ranks sections by term matches (BM25): a rare term counts more than a common one, and a match in
 * a short section more than one in a long section. Page titles and headings weigh more than the
 * text. The share of the terms that a section has counts twice, so sections with every term rank
 * above partial matches.
 */
export function searchRecords(records: SearchRecord[], query: string, limit = 10): SearchHit[] {
  const words = terms(query);
  if (!words.length || !records.length) return [];
  const phrase = query.trim().toLowerCase();
  const averageLength = records.reduce((sum, { text }) => sum + text.length, 0) / records.length;

  const found = records.map((record) => {
    const fields = toFields(record);
    const matches = words.map((word) => ({
      title: Math.min(count(fields.title, word), 1),
      heading: Math.min(count(fields.heading, word), 1),
      text: count(fields.text, word),
    }));
    return { record, fields, matches };
  });

  const weights = words.map((_, i) => {
    const having = found.filter(({ matches }) => {
      const { title, heading, text } = matches[i];
      return Math.max(title, heading, text) >= 1;
    }).length;
    return Math.log(1 + (records.length - having + 0.5) / (having + 0.5));
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);

  const hits: SearchHit[] = [];
  for (const { record, fields, matches } of found) {
    const norm = 0.6 + (0.6 * fields.text.length) / averageLength;
    let score = 0;
    let covered = 0;
    matches.forEach(({ title, heading, text }, i) => {
      score += weights[i] * (1.5 * title + 2.5 * heading + (2.2 * text) / (text + norm));
      covered += weights[i] * Math.min(Math.max(title, heading, text), 1);
    });
    if (score === 0) continue;
    if (words.length > 1) {
      if (fields.heading.includes(phrase) || fields.title.includes(phrase)) score *= 1.5;
      else if (fields.text.includes(phrase)) score *= 1.25;
    }
    hits.push({ record, score: score * fields.weight * (covered / total) ** 2 });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** A short excerpt of `text`: where the most terms of the query stand close to each other. */
export function excerpt(text: string, query: string, length = 160): string {
  const lower = text.toLowerCase();
  const matches: { at: number; word: string }[] = [];
  for (const word of terms(query)) {
    let i = lower.indexOf(word);
    for (let n = 0; i !== -1 && n < 50; n++) {
      if (!isWordChar(lower[i - 1])) matches.push({ at: i, word });
      i = lower.indexOf(word, i + word.length);
    }
  }
  matches.sort((a, b) => a.at - b.at);
  let best = { at: matches[0]?.at ?? 0, words: 0 };
  matches.forEach(({ at }, i) => {
    const near = new Set<string>();
    for (let j = i; j < matches.length && matches[j].at < at + length - 40; j++) {
      near.add(matches[j].word);
    }
    if (near.size > best.words) best = { at, words: near.size };
  });
  const start = Math.max(0, best.at - 40);
  const slice = text.slice(start, start + length).trim();
  return `${start > 0 ? '…' : ''}${slice}${start + length < text.length ? '…' : ''}`;
}
