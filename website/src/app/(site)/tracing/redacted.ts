import files from './recorded-files.json';

/** The personal data in the recorded run. The customer is made up. */
const PERSONAL = {
  email: 'mia@example.com',
  card: '4242 4242 4242 4242',
  name: 'Mia Berger',
  phone: '+49 30 23125 014',
};
export type Personal = keyof typeof PERSONAL;

/** The ten files of the run, shortened to the lines around the personal data. */
export const FILES = files.map(({ name, lines }, file) => ({
  id: `${file} ${name}`,
  name,
  lines: lines.map((text, line) => ({ id: `${file} ${line}`, text })),
}));

const KINDS = new Map(Object.entries(PERSONAL).map(([kind, value]) => [value, kind as Personal]));
const ANY = new RegExp(
  `(${[...KINDS.keys()].map((value) => value.replace(/[.+]/g, '\\$&')).join('|')})`,
);

/** Splits a line into the personal data and the text between. */
export function splitPersonal(line: string): { at: number; part: string; kind?: Personal }[] {
  let at = 0;
  return line.split(ANY).map((part) => {
    const start = at;
    at += part.length;
    return { at: start, part, kind: KINDS.get(part) };
  });
}
