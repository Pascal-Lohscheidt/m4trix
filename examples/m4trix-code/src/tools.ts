import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DependencyLayer, S, Tool } from '@m4trix/core';

/** The directory the agent works in. Every path a tool gets is looked up here. */
export type WorkspaceApi = {
  readonly root: string;
  /** The absolute path of `path`. Throws for one outside of the workspace. */
  resolve(path: string): string;
};

export const Workspace = DependencyLayer.of({ name: 'Workspace' }).define<WorkspaceApi>();

function isInside(directory: string, path: string): boolean {
  const way = relative(directory, path);
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/** Where `path` is when all links are followed. It may be a file that does not exist yet. */
function realPlace(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    if (lstatSync(path, { throwIfNoEntry: false })) {
      throw new Error(`"${path}" is a link that leads nowhere`);
    }
    return join(realPlace(dirname(path)), basename(path));
  }
}

export function createWorkspace(directory: string) {
  const root = resolve(directory);
  return Workspace.make({
    root,
    resolve: (path) => {
      const target = resolve(root, path);
      if (!isInside(root, target) || !isInside(realPlace(root), realPlace(target))) {
        throw new Error(`Path "${path}" is outside the workspace (${root})`);
      }
      return target;
    },
  });
}

const MAX_OUTPUT = 30_000;
/** What a command may print before the rest is dropped, so that `yes` does not fill the memory. */
const MAX_HELD = 1_000_000;
const COMMAND_TIMEOUT = 120_000;
const MAX_COMMAND_TIMEOUT = 3_600_000;
/** How long a command that was told to stop may take to clean up. */
const KILL_AFTER = 2_000;

function truncate(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text;
  // No half of an emoji at the end: some servers refuse the request it is in.
  const start = text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  return `${start}\n… [truncated ${text.length - start.length} characters]`;
}

type CommandResult = { stdout: string; stderr: string; status: string };
type CommandOptions = {
  cwd: string;
  signal: AbortSignal;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
};

/** Runs a program, or a line of shell when there are no `args`. */
function run(
  command: string,
  args: string[] | undefined,
  options: CommandOptions,
): Promise<CommandResult> {
  const { cwd, signal, timeout = COMMAND_TIMEOUT, env } = options;
  signal.throwIfAborted();
  return new Promise((done, fail) => {
    // A process group of its own: what the command starts has to stop with it.
    const child = spawn(command, args ?? [], {
      cwd,
      env: { ...process.env, ...env },
      shell: args === undefined,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const result: CommandResult = { stdout: '', stderr: '', status: '' };
    for (const name of ['stdout', 'stderr'] as const) {
      child[name].setEncoding('utf8').on('data', (text: string) => {
        if (result[name].length < MAX_HELD) result[name] += text;
      });
    }

    const timers: NodeJS.Timeout[] = [];
    const kill = (how: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, how);
      } catch {
        // It has ended already.
      }
    };
    const stop = () => {
      kill('SIGTERM');
      timers.push(setTimeout(kill, KILL_AFTER, 'SIGKILL'));
    };
    const timeUp = () => {
      result.status = `none, stopped after ${timeout} ms`;
      stop();
    };
    timers.push(setTimeout(timeUp, timeout));
    signal.addEventListener('abort', stop, { once: true });
    const settle = () => {
      timers.forEach(clearTimeout);
      signal.removeEventListener('abort', stop);
    };
    child.on('error', (error) => {
      settle();
      fail(error);
    });
    child.on('close', (code, killedBy) => {
      settle();
      if (signal.aborted) return fail(signal.reason);
      result.status ||= String(code ?? killedBy);
      done(result);
    });
  });
}

/**
 * Runs git for a tool that nobody is asked about. The folder may be one that somebody else has
 * packed, with a `.git/config` that names programs. Of what the tools here do, two things would run
 * one: a file system monitor, and fetching what a partial clone leaves out. Look again before you
 * add another command: `git status` and `git diff` also run filters.
 */
function git(args: string[], options: CommandOptions): Promise<CommandResult> {
  // A path is a path: git would read `:(top)` as the whole repository around the workspace.
  const own = ['--literal-pathspecs', '-c', 'core.fsmonitor=false'];
  return run('git', [...own, ...args], { ...options, env: { GIT_ALLOW_PROTOCOL: 'none' } });
}

export const readFileTool = Tool.of({
  name: 'read_file',
  description:
    'Read a text file from the workspace. Returns lines prefixed with their 1-based line number. Use offset/limit for large files.',
})
  .dependsOn(Workspace)
  .input(
    S.Struct({
      path: S.String,
      offset: S.optional(S.Int).annotateKey({ description: '1-based first line' }),
      limit: S.optional(S.Int).annotateKey({ description: 'Max lines (default 2000)' }),
    }),
  )
  .output(S.String)
  .define(async ({ input, layers, signal }) => {
    const path = layers.Workspace.resolve(input.path);
    const lines = (await readFile(path, { encoding: 'utf8', signal })).split('\n');
    const start = Math.max(1, input.offset ?? 1);
    const end = Math.min(lines.length, start - 1 + (input.limit ?? 2000));
    const numbered = lines
      .slice(start - 1, end)
      .map((line, index) => `${String(start + index).padStart(6)}\t${line}`)
      .join('\n');
    const rest = end < lines.length ? `\n… ${lines.length - end} more lines` : '';
    return truncate(numbered + rest);
  });

/** `*` within a path segment, `**` across segments, `?` one character. */
function globToRegExp(glob: string): RegExp {
  const pattern = glob.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) => {
    if (token === '**/') return '(?:.*/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    return token === '?' ? '[^/]' : `\\${token}`;
  });
  return new RegExp(`^${pattern}$`);
}

export const listFilesTool = Tool.of({
  name: 'list_files',
  description:
    'List files in the workspace (git-tracked and untracked, respecting .gitignore), optionally filtered by a glob such as "src/**/*.ts".',
})
  .dependsOn(Workspace)
  .input(S.Struct({ pattern: S.optional(S.String) }))
  .output(S.String)
  .define(async ({ input, layers, signal }) => {
    const { stdout, stderr, status } = await git(
      ['ls-files', '--cached', '--others', '--exclude-standard'],
      { cwd: layers.Workspace.root, signal },
    );
    if (status !== '0') throw new Error(`git ls-files failed: ${stderr}`);
    const matcher = input.pattern ? globToRegExp(input.pattern) : undefined;
    const files = stdout.split('\n').filter((file) => file && (!matcher || matcher.test(file)));
    if (files.length === 0) return 'No files match.';
    const more = files.length > 500 ? `\n… ${files.length - 500} more` : '';
    return files.slice(0, 500).join('\n') + more;
  });

export const grepTool = Tool.of({
  name: 'grep',
  description:
    'Search file contents with an extended regular expression (git grep -E). Returns matching lines as path:line:text.',
})
  .dependsOn(Workspace)
  .input(
    S.Struct({
      pattern: S.String,
      path: S.optional(S.String).annotateKey({ description: 'Directory or file to search in' }),
      ignore_case: S.optional(S.Boolean),
    }),
  )
  .output(S.String)
  .define(async ({ input, layers, signal }) => {
    const args = ['grep', '-n', '-I', '--untracked', '-E'];
    if (input.ignore_case) args.push('-i');
    const { root, resolve: inWorkspace } = layers.Workspace;
    args.push('-e', input.pattern, '--', relative(root, inWorkspace(input.path ?? '.')) || '.');
    const { stdout, stderr, status } = await git(args, { cwd: root, signal });
    if (status === '1') return 'No matches.';
    if (status !== '0') throw new Error(`git grep failed: ${stderr}`);
    return truncate(stdout, 15_000);
  });

// Tools that change something: a person has to say yes before they run (`needsApproval`) ----------

export const writeFileTool = Tool.of({
  name: 'write_file',
  description:
    'Create or overwrite a file with the given content. Prefer edit_file for changes to existing files. Asks the user for permission.',
})
  .dependsOn(Workspace)
  .input(S.Struct({ path: S.String, content: S.String }))
  .output(S.String)
  .needsApproval()
  .define(({ input, layers }) => {
    const target = layers.Workspace.resolve(input.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, input.content);
    return `Wrote ${input.path}`;
  });

type Edit = { path: string; old_string: string; new_string: string; replace_all?: boolean };

/** The file as it is after `edit`. Throws when the edit does not fit. */
export function edited(workspace: WorkspaceApi, edit: Edit): { content: string; count: number } {
  const { path, old_string, new_string, replace_all } = edit;
  if (old_string === '') throw new Error('old_string is empty: use write_file for a new file');
  const parts = readFileSync(workspace.resolve(path), 'utf8').split(old_string);
  const count = parts.length - 1;
  if (count === 0) throw new Error(`old_string not found in ${path}`);
  if (count > 1 && !replace_all) {
    throw new Error(
      `old_string occurs ${count} times in ${path}; add context to make it unique or set replace_all`,
    );
  }
  return { content: parts.join(new_string), count };
}

export const editFileTool = Tool.of({
  name: 'edit_file',
  description:
    'Replace an exact string in a file. old_string must match the file exactly (including whitespace) and be unique unless replace_all is true. Read the file first. Asks the user for permission.',
})
  .dependsOn(Workspace)
  .input(
    S.Struct({
      path: S.String,
      old_string: S.String,
      new_string: S.String,
      replace_all: S.optional(S.Boolean),
    }),
  )
  .output(S.String)
  .needsApproval()
  .define(({ input, layers }) => {
    // The calls of a step run at the same time, and two may edit one file. Nothing here waits, so
    // that no edit works on a content that another one has just replaced.
    const { content, count } = edited(layers.Workspace, input);
    writeFileSync(layers.Workspace.resolve(input.path), content);
    return `Edited ${input.path} (${count} replacement${count === 1 ? '' : 's'})`;
  });

export const bashTool = Tool.of({
  name: 'bash',
  description:
    'Run a shell command in the workspace root and return its exit code, stdout and stderr. Use for builds, tests and git. Asks the user for permission.',
})
  .dependsOn(Workspace)
  .input(
    S.Struct({
      command: S.String,
      timeout_ms: S.optional(
        S.Int.check(S.isBetween({ minimum: 1, maximum: MAX_COMMAND_TIMEOUT })),
      ).annotateKey({ description: `Default ${COMMAND_TIMEOUT}` }),
    }),
  )
  .output(S.String)
  .needsApproval()
  .define(async ({ input, layers, signal }) => {
    const { stdout, stderr, status } = await run(input.command, undefined, {
      cwd: layers.Workspace.root,
      signal,
      timeout: input.timeout_ms,
    });
    const printed = [stdout && `stdout:\n${stdout}`, stderr && `stderr:\n${stderr}`];
    return truncate([`exit code: ${status}`, ...printed.filter(Boolean)].join('\n'));
  });

/** Those that change nothing. */
export const searchTools = [readFileTool, listFilesTool, grepTool] as const;

export const codingTools = [...searchTools, writeFileTool, editFileTool, bashTool] as const;
