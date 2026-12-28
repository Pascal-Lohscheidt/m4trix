import recording from '@/data/agent-run.json';

/**
 * Source of the recorded incident-triage network, by region of
 * `content/snippets/concepts/incident-triage.mts`. The recorder writes it next to the run it made
 * with that code, so what the page shows is what ran.
 */
export type SnippetId = keyof typeof recording.code;

const IDS: SnippetId[] = [
  'events',
  'layers',
  'triage',
  'investigators',
  'findings',
  'remediator',
  'network',
];

export const SNIPPETS = IDS.map((id) => ({ id, file: `${id}.ts`, code: recording.code[id] }));

/** Which snippet defines a node in the event plane. */
export const SNIPPET_FOR: Record<string, SnippetId> = {
  you: 'network',
  main: 'network',
  work: 'network',
  client: 'network',
  auditLog: 'network',
  triage: 'triage',
  logs: 'investigators',
  metrics: 'investigators',
  deploys: 'investigators',
  findings: 'findings',
  remediator: 'remediator',
};
