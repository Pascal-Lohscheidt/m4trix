// @vitest-environment node
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { excerpt, type SearchRecord, searchRecords } from './search-core';

let records: SearchRecord[];

beforeAll(async () => {
  // The pages are read from the folder of the website, and the tests run in the root.
  vi.spyOn(process, 'cwd').mockReturnValue(path.resolve(import.meta.dirname, '../../..'));
  const { buildSearchRecords } = await import('./search');
  records = await buildSearchRecords();
});
afterAll(() => {
  vi.restoreAllMocks();
});

const found = (query: string) => searchRecords(records, query, 3).map(({ record }) => record.id);

describe('the search in the docs', () => {
  it.each([
    ['NEXT_MANUAL_SIG_HANDLE', 'guides/deployment#deploy-without-losing-a-turn'],
    ['terminationGracePeriodSeconds', 'guides/production#at-your-host'],
    ['MAX_PER_MINUTE', 'project/security#limits-per-user'],
    ['TRACE_S3_BUCKET', 'tracing/cli-and-viewer#start-the-viewer'],
    ['rate limit', 'project/security#limits-per-user'],
    ['delete all data of a user', 'guides/postgres-store#delete-all-data-of-a-user'],
    ['database down', 'guides/production#when-the-database-is-down'],
    ['stop the app when deploying', 'guides/deployment#deploy-without-losing-a-turn'],
    ['what has a user cost', 'guides/error-handling-observability#what-a-user-has-cost'],
  ])('finds "%s"', (query, id) => {
    expect(found(query)).toContain(id);
  });

  it('shows names as they are written in the code', () => {
    const limits = records.find(({ id }) => id === 'project/security#limits-per-user');
    expect(excerpt(limits?.text ?? '', 'MAX_PER_MINUTE')).toContain('MAX_PER_MINUTE');
  });

  it('finds nothing for a word that is in no page', () => {
    expect(found('xylophone')).toEqual([]);
  });
});
