// @vitest-environment node
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChatModel, ModelToolMessage } from '@m4trix/core';
import { scriptedModel } from '@m4trix/core/testing';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { parseCliArgs } from './args.js';
import { runProgram } from './program.js';

let root: string;
const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'm4trix-code-')));
  await writeFile(join(root, 'greeting.txt'), 'Hello world\n');
});
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  await rm(root, { recursive: true, force: true });
});

/** The whole program on a terminal of its own, or with its input from a pipe. */
function start(model: ChatModel, argv: string[] = [], { isTTY = false } = {}) {
  const input = Object.assign(new PassThrough(), { isTTY, setRawMode: () => {} });
  const output = Object.assign(new PassThrough(), { isTTY, columns: 200 });
  let shown = '';
  /** Up to where a test has looked at it. */
  let seen = 0;
  output.setEncoding('utf8').on('data', (text) => {
    shown += text;
  });
  const args = parseCliArgs(['--cwd', root, ...argv], {});
  const program = {
    input,
    exit: runProgram({ args, model, input, output }),
    text: () => shown,
    /** Waits until this is on the screen, after what was waited for before. */
    async until(expected: string) {
      const from = seen;
      await vi.waitFor(() => expect(shown.slice(from)).toContain(expected), 5_000);
      seen = shown.indexOf(expected, from) + expected.length;
    },
    async answer(question: string, text: string) {
      await program.until(question);
      input.write(`${text}\n`);
    },
  };
  cleanups.push(() => {
    input.end(); // It leaves when nobody can answer any more.
    return program.exit;
  });
  return program;
}

const edit = {
  toolName: 'edit_file',
  input: { path: 'greeting.txt', old_string: 'world', new_string: 'moon' },
};
const greeting = () => readFile(join(root, 'greeting.txt'), 'utf8');
/** What the model was told about the calls before its request number `index`. */
const resultsIn = (model: ReturnType<typeof scriptedModel>, index: number) =>
  model.requests[index]?.messages
    .filter((message): message is ModelToolMessage => message.role === 'tool')
    .flatMap(({ content }) => content);

describe('m4trix-code', () => {
  test('a turn with tools: reads, asks, edits, answers', async () => {
    const model = scriptedModel([
      {
        text: 'Let me look.',
        toolCalls: [{ toolName: 'read_file', input: { path: 'greeting.txt' } }],
      },
      { toolCalls: [edit], usage: { inputTokens: 1200, outputTokens: 30 } },
      { text: 'Changed it.', usage: { inputTokens: 1300, outputTokens: 4 } },
    ]);
    const program = start(model);
    await program.answer('> ', 'Greet the moon');
    await program.until('⏺ read_file(greeting.txt)\n  ⎿       1\tHello world');
    await program.until('? Edit greeting.txt\n    - world\n    + moon');
    expect(await greeting()).toBe('Hello world\n');
    await program.answer('Allow? [y/N/reason] ', 'y');
    await program.until('⏺ edit_file(greeting.txt)\n  ⎿  Edited greeting.txt (1 replacement)');
    await program.until('Changed it.\n✓ done · 2,500 in / 34 out tokens');
    expect(await greeting()).toBe('Hello moon\n');
    await program.answer('> ', '/exit');

    expect(await program.exit).toBe(0);
    expect(model.requests[0]?.system).toContain(`Workspace root: ${root}`);
  });

  test('a refused call does not run, and the model gets the reason', async () => {
    const model = scriptedModel([
      { toolCalls: [edit, { toolName: 'bash', input: { command: 'touch no.txt' } }] },
      'As you like.',
    ]);
    const program = start(model);
    await program.answer('> ', 'Greet the moon');
    await program.answer('Allow? [y/N/reason] ', 'the world is fine');
    await program.until('? Run: touch no.txt');
    await program.answer('Allow? [y/N/reason] ', '');
    await program.until('As you like.\n✓ done');

    expect(await greeting()).toBe('Hello world\n');
    expect(resultsIn(model, 1)).toMatchObject([
      { isError: true, output: expect.stringContaining('Their reason: the world is fine') },
      { isError: true, output: expect.stringContaining('the user refused it.') },
    ]);
  });

  test('an edit that does not fit goes back to the model, and nobody is asked', async () => {
    const wrong = { ...edit, input: { ...edit.input, old_string: 'universe' } };
    const model = scriptedModel([{ toolCalls: [wrong] }, 'I will look again.']);
    const program = start(model, ['-p', 'Greet the moon']);

    expect(await program.exit).toBe(0);
    expect(program.text()).not.toContain('Allow?');
    expect(resultsIn(model, 1)).toMatchObject([
      { isError: true, output: expect.stringContaining('old_string not found in greeting.txt') },
    ]);
  });

  test('-p answers one prompt; --yes allows its calls', async () => {
    const model = scriptedModel([{ toolCalls: [edit] }, 'Done.']);
    const program = start(model, ['-p', 'Greet the moon', '--yes']);

    expect(await program.exit).toBe(0);
    expect(program.text()).toContain('(allowed by --yes)');
    expect(await greeting()).toBe('Hello moon\n');
  });

  test('-p exits with 1 when nobody can allow a call, or the model fails', async () => {
    const unasked = start(scriptedModel([{ toolCalls: [edit] }]), ['-p', 'Greet the moon']);
    unasked.input.end();
    expect(await unasked.exit).toBe(1);
    expect(await greeting()).toBe('Hello world\n');

    const broken = start(scriptedModel([{ error: new Error('wrong key') }]), ['-p', 'Hi']);
    expect(await broken.exit).toBe(1);
    expect(broken.text()).toContain('✗ turn failed (agent-error): wrong key');
  });

  test('a session goes on after a restart, and asks again what was left open', async () => {
    const session = ['--session', join(root, 'session')];
    const first = start(scriptedModel(['Hello.', { toolCalls: [edit] }]), session);
    await first.answer('> ', 'Hi');
    await first.answer('> ', 'Greet the moon');
    await first.until('Allow? [y/N/reason] ');
    first.input.end(); // The terminal is closed.
    expect(await first.exit).toBe(0);

    const model = scriptedModel(['It is done.', 'You said Hi.']);
    const second = start(model, session);
    await second.until('continues conversation');
    await second.until('? Edit greeting.txt\n    - world\n    + moon');
    await second.answer('Allow? [y/N/reason] ', 'y');
    await second.until('It is done.\n✓ done');
    expect(await greeting()).toBe('Hello moon\n');
    await second.answer('> ', 'What did I say first?');
    await second.until('You said Hi.');

    expect(model.requests[1]?.messages.map(({ role, content }) => [role, content])).toEqual([
      ['user', 'Hi'],
      ['assistant', [{ type: 'text', text: 'Hello.' }]],
      ['user', 'Greet the moon'],
      ['assistant', [expect.objectContaining({ toolName: 'edit_file' })]],
      ['tool', [expect.objectContaining({ output: 'Edited greeting.txt (1 replacement)' })]],
      ['assistant', [{ type: 'text', text: 'It is done.' }]],
      ['user', 'What did I say first?'],
    ]);
  });

  test('/clear starts a conversation without the old one, also after a restart', async () => {
    const session = ['--session', join(root, 'session')];
    const model = scriptedModel(['One.', 'Two.']);
    const first = start(model, session);
    await first.answer('> ', 'First');
    await first.answer('> ', '/clear');
    await first.answer('> ', 'Second');
    await first.answer('> ', '/exit');
    await first.exit;
    expect(model.requests[1]?.messages).toEqual([{ role: 'user', content: 'Second' }]);

    const again = scriptedModel(['Three.']);
    await start(again, [...session, '-p', 'Third']).exit;
    expect(again.requests[0]?.messages).toMatchObject([{ content: 'Second' }, {}, {}]);
  });

  test('a conversation over the budget is summarized, and the user is told', async () => {
    const page = `${'All work and no play. '.repeat(400)}\n`;
    await writeFile(join(root, 'long.txt'), page);
    const read = { toolCalls: [{ toolName: 'read_file', input: { path: 'long.txt' } }] };
    const answers = scriptedModel([read, read, read, read, read, 'It is dull.']);
    const summaries = scriptedModel(Array(5).fill('The user wants a review of long.txt.'));
    const model: ChatModel = {
      id: 'scripted',
      stream: (request, options) => (request.tools ? answers : summaries).stream(request, options),
    };
    const program = start(model, ['-p', 'Review long.txt', '--context-budget', '4000']);

    expect(await program.exit).toBe(0);
    expect(program.text()).toContain(
      '⎿  The conversation got long: a summary stands in for its older part.',
    );
    expect(program.text()).toContain('It is dull.\n✓ done');
    expect(summaries.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(answers.requests.at(-1)?.messages[0])).toContain(
      'The user wants a review of long.txt.',
    );
  });

  test('a search is done by a sub-agent: the terminal shows its steps, the model gets the answer', async () => {
    const model = scriptedModel(({ messages, tools = [] }) => {
      const isDone = messages.at(-1)?.role === 'tool';
      if (tools.some(({ name }) => name === 'bash')) {
        if (isDone) return { text: 'It says hello.', usage: { inputTokens: 100, outputTokens: 5 } };
        return {
          toolCalls: [{ toolName: 'explore', input: { task: 'Who is greeted, and where?' } }],
        };
      }
      const usage = { inputTokens: 400, outputTokens: 10 };
      if (isDone) return { text: 'The world, in greeting.txt:1.', usage };
      const list = { toolName: 'list_files', input: { pattern: '*.txt' } };
      return {
        toolCalls: [{ toolName: 'read_file', input: { path: 'greeting.txt' } }, list],
        usage,
      };
    });
    const program = start(model, ['-p', 'What does it say?']);

    expect(await program.exit).toBe(0);
    await program.until('⏺ explore(Who is greeted, and where?)');
    await program.until('  ⎿  read_file(greeting.txt)');
    await program.until('  ⎿  list_files(*.txt)');
    await program.until('  ⎿  The world, in greeting.txt:1.');
    // What it used counts too.
    await program.until('It says hello.\n✓ done · 900 in / 25 out tokens');
    // It knows its task only, and can change nothing.
    expect(model.requests[1]?.messages).toEqual([
      { role: 'user', content: 'Who is greeted, and where?' },
    ]);
    const names = model.requests[1]?.tools?.map(({ name }) => name);
    expect(names).toEqual(['read_file', 'list_files', 'grep']);
    expect(resultsIn(model, 3)).toMatchObject([{ output: 'The world, in greeting.txt:1.' }]);
  });

  test('a turn that was cut off is not settled when its session goes on', async () => {
    const session = ['--session', join(root, 'session')];
    const broken = scriptedModel([{ error: new Error('wrong key') }]);
    expect(await start(broken, [...session, '-p', 'Hi']).exit).toBe(1);

    const again = start(scriptedModel([]), session);
    await again.until('The last turn was cut off.');
  });

  test('--max-steps: the last call has to answer', async () => {
    const read = { toolCalls: [{ toolName: 'read_file', input: { path: 'greeting.txt' } }] };
    const model = scriptedModel([read, 'That is all I know.']);
    const program = start(model, ['-p', 'Read it twice', '--max-steps', '2']);

    expect(await program.exit).toBe(0);
    expect(model.requests[1]?.toolChoice).toBe('none');
    expect(program.text()).toContain('That is all I know.\nStopped at --max-steps');
  });

  test('Ctrl+C cancels the turn; the next one knows what core kept of it', async () => {
    const never = new Promise(() => {});
    const model = scriptedModel([
      { text: 'Half an ans', waitFor: never },
      { toolCalls: [{ toolName: 'bash', input: { command: 'echo started > log; sleep 60' } }] },
      'Where were we?',
    ]);
    const program = start(model, [], { isTTY: true });
    await program.answer('> ', 'First');
    await program.until('Half an ans');
    program.input.write('\x03');
    await program.until('not kept');
    await program.until('✗ turn cancelled');

    await program.answer('> ', 'Second');
    await program.answer('Allow? [y/N/reason] ', 'y');
    await vi.waitFor(() => readFile(join(root, 'log')), 5_000);
    program.input.write('\x03');
    await program.until('Interrupted. It may have taken effect, and the model is told so.');
    await program.until('✗ turn cancelled');

    await program.answer('> ', 'Third');
    await program.until('Where were we?');
    expect(JSON.stringify(model.requests[1]?.messages)).not.toContain('Half an ans');
    expect(resultsIn(model, 2)).toMatchObject([
      { isError: true, output: expect.stringContaining('may have taken effect') },
    ]);

    // Without a turn it leaves.
    await program.until('> ');
    program.input.write('\x03');
    expect(await program.exit).toBe(0);
  });

  test('Ctrl+C at a question leaves it open; the next message refuses the call', async () => {
    const model = scriptedModel([{ toolCalls: [edit] }, 'Fine.']);
    const program = start(model, [], { isTTY: true });
    // Typed ahead: it is the next message, not the answer to a question that was not there yet.
    program.input.write('Greet the moon\ny\n');
    await program.until('Allow? [y/N/reason] ');
    program.input.write('\x03');
    await program.until('left undecided');
    await program.until('Fine.');

    expect(await greeting()).toBe('Hello world\n');
    expect(resultsIn(model, 1)).toMatchObject([
      { isError: true, output: expect.stringContaining('who wrote a new message instead') },
    ]);
    expect(model.requests[1]?.messages.at(-1)).toEqual({ role: 'user', content: 'y' });
  });

  test('says why it waits for the model, and that an answer starts over', async () => {
    const busy = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: { 'retry-after': '0' },
    });
    const model = scriptedModel([
      { error: busy },
      { text: 'Hel', error: new TypeError('terminated') },
      'Hello.',
    ]);
    const program = start(model, ['-p', 'Hi']);

    expect(await program.exit).toBe(0);
    expect(program.text()).toContain('⎿  The model call failed. Asking again in 0.0 s.');
    expect(program.text()).toMatch(
      /Hel\n {2}⎿ {2}It starts over: what it wrote so far is void\.\n {2}⎿ {2}The model call failed\. .*\nHello\.\n/,
    );
  });

  test('spells out control characters that could hide what a call does', async () => {
    const command = 'rm -rf build\r\x1b[2Kls \u202e';
    const model = scriptedModel([{ toolCalls: [{ toolName: 'bash', input: { command } }] }]);
    const program = start(model);
    await program.answer('> ', 'List');
    await program.until('? Run: rm -rf build\\u000d\\u001b[2Kls \\u202e');
  });
});
