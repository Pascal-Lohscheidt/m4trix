// @vitest-environment node
import { describe, expect, test } from 'vitest';
import { parseCliArgs } from './args.js';

describe('CLI arguments', () => {
  test('a leading -- (pnpm start -- …) is not an argument', () => {
    const argv = ['-p', 'fix it', '--yes', '--session', '/tmp/s', '--context-budget', '2000'];
    const expected = { print: 'fix it', yes: true, session: '/tmp/s', contextBudget: 2000 };

    expect(parseCliArgs(['--', ...argv], {})).toMatchObject(expected);
    expect(parseCliArgs(argv, {})).toMatchObject(expected);
  });

  test('anything else that is not an option is still refused', () => {
    expect(() => parseCliArgs(['--', 'stray'], {})).toThrow(/Unexpected argument 'stray'/);
    expect(() => parseCliArgs(['--', '--', '-p', 'x'], {})).toThrow(/Unexpected argument/);
  });

  test('defaults: the model from M4TRIX_CODE_MODEL, the limits, no session', () => {
    expect(parseCliArgs([], { M4TRIX_CODE_MODEL: 'some-model' })).toEqual({
      print: undefined,
      root: process.cwd(),
      model: 'some-model',
      yes: false,
      maxSteps: 60,
      contextBudget: 100_000,
      session: undefined,
      trace: false,
    });
    expect(parseCliArgs([], {})).toMatchObject({ model: 'gpt-5.4' });
  });

  test('directories count from where pnpm was started', () => {
    const env = { INIT_CWD: '/home/me/repo' };
    expect(parseCliArgs([], env)).toMatchObject({ root: '/home/me/repo' });
    expect(parseCliArgs(['--cwd', '../other', '--session', 'chat'], env)).toMatchObject({
      root: '/home/me/other',
      session: '/home/me/repo/chat',
    });
  });

  test('limits that are no whole numbers from 1 are refused', () => {
    for (const value of ['0', '1.5', 'many', '']) {
      expect(() => parseCliArgs(['--max-steps', value], {})).toThrow(`from 1, got "${value}"`);
      expect(() => parseCliArgs(['--context-budget', value], {})).toThrow(/--context-budget must/);
    }
  });
});
