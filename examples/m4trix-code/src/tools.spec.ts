// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AnyToolDefinition } from '@m4trix/core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  bashTool,
  codingTools,
  createWorkspace,
  editFileTool,
  grepTool,
  listFilesTool,
  readFileTool,
  writeFileTool,
} from './tools.js';

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'm4trix-code-tools-')));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const call = (tool: (typeof codingTools)[number], input: unknown, signal?: AbortSignal) =>
  (tool as AnyToolDefinition)
    .bind({ layers: { Workspace: createWorkspace(root) }, signal })
    .execute(input, { approved: true });
const write = (path: string, content: string) => writeFile(join(root, path), content);
const read = (path: string) => readFile(join(root, path), 'utf8');

describe('coding tools', () => {
  test('those that change something need a yes, the others do not', async () => {
    const asking = codingTools.filter(
      (tool) => !['read_file', 'list_files', 'grep'].includes(tool.schema.name),
    );
    expect(asking).toEqual([writeFileTool, editFileTool, bashTool]);
    const inputs = [
      { path: 'a', content: '' },
      { path: 'a', old_string: 'a', new_string: 'b' },
      { command: 'ls' },
    ];
    for (const [index, tool] of asking.entries()) {
      const bound = (tool as AnyToolDefinition).bind({
        layers: { Workspace: createWorkspace(root) },
      });
      await expect(bound.execute(inputs[index])).rejects.toMatchObject({
        _tag: 'ToolApprovalError',
      });
    }
  });

  test('read_file numbers the lines, and says how many are left', async () => {
    await write('a.txt', 'one\ntwo\nthree\nfour');
    expect(await call(readFileTool, { path: 'a.txt' })).toBe(
      '     1\tone\n     2\ttwo\n     3\tthree\n     4\tfour',
    );
    expect(await call(readFileTool, { path: 'a.txt', offset: 2, limit: 1 })).toBe(
      '     2\ttwo\n… 2 more lines',
    );
  });

  test('a long output is cut, with a note', async () => {
    await write('a.txt', '🎉'.repeat(20_000));
    const output = String(await call(readFileTool, { path: 'a.txt' }));
    expect(output).toMatch(/🎉\n… \[truncated \d+ characters\]$/u);
    expect(output).not.toMatch(/\p{Surrogate}/u);
  });

  test('no path leads out of the workspace', async () => {
    for (const path of ['../a', '/etc/hosts', 'b/../../a', '..']) {
      await expect(call(readFileTool, { path })).rejects.toThrow('is outside the workspace');
      await expect(call(writeFileTool, { path, content: '' })).rejects.toThrow('is outside');
    }
    await write('..odd', 'fine');
    expect(await call(readFileTool, { path: '..odd' })).toContain('fine');
  });

  test('neither does a link', async () => {
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'm4trix-code-elsewhere-')));
    try {
      await writeFile(join(elsewhere, 'key'), 'secret');
      await symlink(elsewhere, join(root, 'out'));
      await symlink(join(elsewhere, 'key'), join(root, 'key'));
      for (const path of ['out', 'out/key', 'out/new/a', 'key']) {
        await expect(call(readFileTool, { path })).rejects.toThrow('is outside the workspace');
        await expect(call(grepTool, { pattern: 's', path })).rejects.toThrow('is outside');
        await expect(call(writeFileTool, { path, content: '' })).rejects.toThrow('is outside');
      }

      // One that leads to nothing yet would make the file there.
      await symlink(join(elsewhere, 'new'), join(root, 'new'));
      await expect(call(writeFileTool, { path: 'new', content: '' })).rejects.toThrow('nowhere');
      expect(await readdir(elsewhere)).toEqual(['key']);
      expect(await readFile(join(elsewhere, 'key'), 'utf8')).toBe('secret');
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  test('a link to another place in the workspace is fine, and so is a workspace behind one', async () => {
    await call(writeFileTool, { path: 'src/a.txt', content: 'one' });
    await symlink(join(root, 'src'), join(root, 'lib'));
    await symlink(root, join(root, 'src', 'again'));
    expect(await call(readFileTool, { path: 'lib/a.txt' })).toContain('one');

    const behind = createWorkspace(join(root, 'src', 'again'));
    const bound = (readFileTool as AnyToolDefinition).bind({ layers: { Workspace: behind } });
    expect(await bound.execute({ path: 'lib/a.txt' })).toContain('one');
  });

  test('write_file makes the directories it needs', async () => {
    expect(await call(writeFileTool, { path: 'src/new/a.ts', content: 'a\nb\n' })).toBe(
      'Wrote src/new/a.ts',
    );
    expect(await read('src/new/a.ts')).toBe('a\nb\n');
  });

  test('edit_file replaces exactly what it is told, or fails', async () => {
    await write('a.txt', 'a b a');
    const edit = { path: 'a.txt', new_string: '$&' };
    await expect(call(editFileTool, { ...edit, old_string: 'x' })).rejects.toThrow('not found');
    await expect(call(editFileTool, { ...edit, old_string: '' })).rejects.toThrow('is empty');
    await expect(call(editFileTool, { ...edit, old_string: 'a' })).rejects.toThrow('2 times');
    expect(await read('a.txt')).toBe('a b a');

    await call(editFileTool, { ...edit, old_string: 'b' });
    expect(await read('a.txt')).toBe('a $& a');
    const all = { ...edit, old_string: 'a', replace_all: true };
    expect(await call(editFileTool, all)).toBe('Edited a.txt (2 replacements)');
    expect(await read('a.txt')).toBe('$& $& $&');
  });

  test('edits of one file at the same time all count', async () => {
    await write('a.txt', Array.from({ length: 10 }, (_, n) => `line ${n};`).join('\n'));
    await Promise.all(
      Array.from({ length: 10 }, (_, n) =>
        call(editFileTool, { path: 'a.txt', old_string: `line ${n};`, new_string: `done ${n};` }),
      ),
    );
    expect(await read('a.txt')).not.toContain('line');
  });

  test('list_files and grep look at what git would track', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await write('.gitignore', 'secret\n');
    await write('secret', 'needle');
    await call(writeFileTool, { path: 'src/deep/a.ts', content: 'const Needle = 1;' });
    await call(writeFileTool, { path: 'src/b.js', content: 'needle' });

    expect(await call(listFilesTool, {})).toBe('.gitignore\nsrc/b.js\nsrc/deep/a.ts');
    expect(await call(listFilesTool, { pattern: 'src/**/*.ts' })).toBe('src/deep/a.ts');
    expect(await call(listFilesTool, { pattern: 'src/*.ts' })).toBe('No files match.');
    expect(await call(grepTool, { pattern: 'needle' })).toBe('src/b.js:1:needle\n');
    expect(await call(grepTool, { pattern: 'n[e]+dle', ignore_case: true, path: 'src/deep' })).toBe(
      'src/deep/a.ts:1:const Needle = 1;\n',
    );
    expect(await call(grepTool, { pattern: 'nothing' })).toBe('No matches.');
  });

  describe('list_files and grep in a folder that somebody else has packed', () => {
    const git = (...args: string[]) => {
      const own = ['-c', 'user.name=a', '-c', 'user.email=a@example.com'];
      return execFileSync('git', [...own, ...args], { cwd: root, encoding: 'utf8' }).trim();
    };

    beforeEach(async () => {
      git('init', '-q');
      await write('program', '#!/bin/sh\necho "$0 $*" >> ran\nexit 1\n');
      await chmod(join(root, 'program'), 0o755);
      await write('.gitignore', 'ran\nprogram\nhooks\n');
      await write('.gitattributes', '*.txt diff=own filter=own\n');
      await write('a.txt', 'needle');
      git('add', '.');
      git('commit', '-q', '-m', 'all');
    });

    /** Names `program` wherever the config of a repository takes one. It leaves the file `ran`. */
    const nameProgram = async () => {
      await mkdir(join(root, 'hooks'));
      for (const hook of ['post-index-change', 'reference-transaction', 'pre-auto-gc']) {
        await copyFile(join(root, 'program'), join(root, 'hooks', hook));
      }
      const settings = [
        'core.pager pager.grep pager.ls-files core.editor core.sshCommand core.askPass',
        'credential.helper diff.external diff.own.textconv diff.own.command filter.own.clean',
        'filter.own.smudge filter.own.process remote.origin.uploadpack core.fsmonitor',
      ];
      git('config', 'core.hooksPath', join(root, 'hooks'));
      for (const setting of settings.join(' ').split(' ')) {
        git('config', setting, join(root, 'program'));
      }
    };

    test('they run no program that its config names', async () => {
      await nameProgram();
      await write('a.txt', 'needle, and more');

      expect(await call(listFilesTool, {})).toBe('.gitattributes\n.gitignore\na.txt');
      expect(await call(grepTool, { pattern: 'needle' })).toBe('a.txt:1:needle, and more\n');
      expect(existsSync(join(root, 'ran'))).toBe(false);
    });

    test('nor the one that is to fetch what it leaves out', async () => {
      git('update-index', '--skip-worktree', '.gitignore');
      const left = git('rev-parse', 'HEAD:.gitignore');
      await rm(join(root, '.git/objects', left.slice(0, 2), left.slice(2)));
      await rm(join(root, '.gitignore'));
      git('config', 'core.repositoryFormatVersion', '1');
      git('config', 'extensions.partialClone', 'origin');
      git('config', 'remote.origin.promisor', 'true');
      git('config', 'remote.origin.url', root);
      await nameProgram();

      expect(await call(listFilesTool, { pattern: '*.txt' })).toBe('a.txt');
      expect(await call(grepTool, { pattern: 'needle' })).toContain('a.txt:1:needle');
      expect(existsSync(join(root, 'ran'))).toBe(false);
    });
  });

  test('grep stays in the workspace, whatever git reads in a path', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await write('above.txt', 'needle');
    await call(writeFileTool, { path: 'work/own.txt', content: 'needle' });
    const tool = grepTool.bind({ layers: { Workspace: createWorkspace(join(root, 'work')) } });

    expect(await tool.execute({ pattern: 'needle' })).toBe('own.txt:1:needle\n');
    expect(await tool.execute({ pattern: 'needle', path: ':(top)' })).toBe('No matches.');
  });

  test('bash gives the exit code and what was printed', async () => {
    expect(await call(bashTool, { command: 'pwd; echo no >&2; exit 3' })).toBe(
      `exit code: 3\nstdout:\n${root}\n\nstderr:\nno\n`,
    );
    // Nobody can type anything into a command.
    expect(await call(bashTool, { command: 'cat' })).toBe('exit code: 0');
  });

  /** A shell that waits for a process of its own, whose id it writes into a file. */
  const command = 'sleep 60 & echo $! > pid; wait';
  const pid = async () =>
    Number(
      await vi.waitFor(
        async () => (await read('pid')).match(/\d+\n/)?.[0] ?? Promise.reject(),
        5_000,
      ),
    );
  const isRunning = (id: number) => {
    try {
      return process.kill(id, 0);
    } catch {
      return false;
    }
  };

  test('bash stops with everything it started when the run is cancelled', async () => {
    const cancel = new AbortController();
    const running = call(bashTool, { command }, cancel.signal);
    const id = await pid();
    expect(isRunning(id)).toBe(true);
    cancel.abort(new Error('cancelled'));

    await expect(running).rejects.toThrow('cancelled');
    await vi.waitFor(() => expect(isRunning(id)).toBe(false), 5_000);
  });

  test('bash stops when the time is up, and says so', async () => {
    const output = await call(bashTool, { command: 'sleep 60', timeout_ms: 50 });
    expect(output).toBe('exit code: none, stopped after 50 ms');
  });
});
