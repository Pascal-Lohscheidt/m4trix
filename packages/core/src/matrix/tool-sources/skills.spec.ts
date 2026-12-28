// @vitest-environment node
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { AgentToolCollection } from '../tool.js';
import type { ToolSource } from '../tool-source.js';
import { type SkillFiles, skills, skillsFromDirectory } from './skills.js';

/** The two tools as an agent has them. */
const inAgent = async (files: SkillFiles, signal = new AbortController().signal) => {
  const all = await new AgentToolCollection([], {}, () => {}, undefined, { signal }).with([
    skills(files),
  ]);
  const run = async (name: string, input: unknown) => {
    const tool = all.toTools().find(({ schema }) => schema.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.executeForModel(input);
  };
  return {
    schemas: all.toJsonSchemas(),
    load: (name: string) => run('load_skill', { name }),
    readFile: (skill: string, path: string) => run('read_skill_file', { skill, path }),
  };
};

const messageOf = (result: { ok: boolean; error?: { message: string } }) => result.error?.message;

const PDF = `---
name: pdf
description: Fill in and read PDF forms.
---

# PDF

Run scripts/fill.py.
`;

const inMemory = (more: Record<string, string> = {}): SkillFiles => ({
  list: () => [
    { name: 'pdf', description: 'Fill in and\nread PDF forms.' },
    { name: 'release notes', description: 'Write release notes' },
  ],
  read: (skill, path) => {
    const files: Record<string, string> = {
      'pdf/SKILL.md': PDF,
      'release notes/SKILL.md': '# Notes',
      ...more,
    };
    const text = files[`${skill}/${path}`];
    if (text === undefined) throw new Error(`No file ${path} in ${skill}`);
    return text;
  },
});

describe('skills', () => {
  test('tells the model which skills there are and what for', async () => {
    const { schemas } = await inAgent(inMemory());

    expect(schemas.map(({ name }) => name)).toEqual(['load_skill', 'read_skill_file']);
    expect(schemas[0]?.description).toMatch(
      /- pdf: Fill in and read PDF forms\.\n- release notes: Write release notes$/,
    );
    expect(schemas[0]?.parameters.properties).toMatchObject({
      name: { enum: ['pdf', 'release notes'] },
    });
  });

  test('loads the instructions, without what is above them', async () => {
    const { load } = await inAgent(inMemory());

    expect(await load('pdf')).toEqual({ ok: true, output: '# PDF\n\nRun scripts/fill.py.\n' });
    expect(await load('release notes')).toEqual({ ok: true, output: '# Notes' });
  });

  test('reads a file of a skill', async () => {
    const { readFile: read } = await inAgent(
      inMemory({ 'pdf/scripts/fill.py': 'print(1)', 'pdf/Übersicht (neu).md': 'Hallo' }),
    );

    expect(await read('pdf', 'scripts/fill.py')).toEqual({ ok: true, output: 'print(1)' });
    expect(await read('pdf', './scripts/fill.py')).toEqual({ ok: true, output: 'print(1)' });
    expect(await read('pdf', 'Übersicht (neu).md')).toEqual({ ok: true, output: 'Hallo' });
  });

  test('says what went wrong: no such skill, no such file, no text', async () => {
    const { load, readFile: read } = await inAgent(
      inMemory({ 'pdf/logo.png': 'PNG\0\0', 'pdf/long.txt': 'x'.repeat(100_010) }),
    );

    expect(messageOf(await load('docx'))).toMatch(/Invalid input.*name: .*"pdf"/s);
    expect(messageOf(await read('docx', 'a.md'))).toMatch(/Invalid input.*skill: /s);
    expect(messageOf(await read('pdf', 'a.md'))).toBe(
      'Tool "read_skill_file" failed: No file a.md in pdf',
    );
    expect(messageOf(await read('pdf', 'logo.png'))).toBe(
      'Tool "read_skill_file" failed: "logo.png" is not a text file',
    );
    expect(await read('pdf', 'long.txt')).toEqual({
      ok: true,
      output: `${'x'.repeat(100_000)}\n[cut here: 10 more characters]`,
    });
  });

  test('never asks for a path that could leave the folder of the skill', async () => {
    const read = vi.fn(() => 'secret');
    const agent = await inAgent({ ...inMemory(), read });

    for (const path of [
      '',
      '.',
      '..',
      '../other/SKILL.md',
      'scripts/../../other/SKILL.md',
      'scripts/..',
      './../x',
      '/etc/passwd',
      '//server/share',
      'scripts//x',
      'scripts/',
      '..\\other',
      'C:\\Windows',
      'C:/Windows',
      'file:///etc/passwd',
      '%2e%2e/other',
      '..%2fother',
      '%252e%252e/other',
      '\uFF0E\uFF0E/other', // full-width dots, which some systems read as dots
      '\u2024\u2024/other', // one dot leaders, the same
      '..\uFF0Fother', // a full-width slash
      '.secrets',
      'scripts/.git/config',
      '.. /other',
      'x.',
      'x ',
      'a\0.md',
      'a\n.md',
      'a?b',
      'a#b',
      '~/x',
      'x'.repeat(501),
    ]) {
      expect(messageOf(await agent.readFile('pdf', path)), JSON.stringify(path)).toMatch(
        /is not a path inside the skill/,
      );
    }
    expect(read).not.toHaveBeenCalled();
  });

  test('adds nothing without skills, and refuses two with one name', async () => {
    expect((await inAgent({ ...inMemory(), list: async () => [] })).schemas).toEqual([]);

    const pdf = { name: 'pdf', description: 'PDF' };
    await expect(inAgent({ ...inMemory(), list: () => [pdf, pdf] })).rejects.toThrow(
      'Two skills are named "pdf"',
    );
  });

  test('stops waiting for a file when the run ends', async () => {
    const run = new AbortController();
    const { load } = await inAgent(
      { ...inMemory(), read: () => new Promise(() => {}) },
      run.signal,
    );
    const reason = new Error('run ended');

    const waiting = load('pdf');
    run.abort(reason);

    await expect(waiting).rejects.toBe(reason);
  });

  test('is a source like any other', () => {
    expectTypeOf(skills(inMemory())).toEqualTypeOf<ToolSource>();
  });
});

describe('skillsFromDirectory', () => {
  let root: string;
  let dir: string;
  const add = async (path: string, text: string) => {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), text);
  };
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'skills-'));
    dir = join(root, 'skills');
    await add('pdf/SKILL.md', PDF);
    await add('pdf/scripts/fill.py', 'print(1)');
    await add('alpha/SKILL.md', '---\ndescription: First\n---\nDo it');
    await add('no-skill/README.md', 'Nothing here');
    await add('.hidden/SKILL.md', PDF);
    await add('loose.md', 'A file, no skill');
    await writeFile(join(root, 'secret.txt'), 'hunter2');
    await symlink(join(root, 'secret.txt'), join(dir, 'pdf/link.txt'));
    await symlink(root, join(dir, 'pdf/out'));
    await symlink(root, join(dir, 'linked'));
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  test('lists the folders that hold a SKILL.md, by name', async () => {
    const files = skillsFromDirectory({ dir, readdir, readFile });

    expect(await files.list()).toEqual([
      { name: 'alpha', description: 'First' },
      { name: 'pdf', description: 'Fill in and read PDF forms.' },
    ]);
  });

  test('reads their files, and follows no link', async () => {
    const agent = await inAgent(skillsFromDirectory({ dir, readdir, readFile }));

    expect(await agent.load('alpha')).toEqual({ ok: true, output: 'Do it' });
    expect(await agent.readFile('pdf', 'scripts/fill.py')).toEqual({
      ok: true,
      output: 'print(1)',
    });
    for (const path of ['link.txt', 'out/secret.txt', 'missing.md', 'scripts', 'SKILL.md/x']) {
      expect(messageOf(await agent.readFile('pdf', path))).toBe(
        `Tool "read_skill_file" failed: The skill "pdf" has no file "${path}"`,
      );
    }
  });

  test('checks names and paths itself, as it can be used without `skills`', async () => {
    const files = skillsFromDirectory({ dir, readdir, readFile });

    await expect(files.read('..', 'secret.txt')).rejects.toThrow(/has no file/);
    await expect(files.read('pdf', '../../secret.txt')).rejects.toThrow(/has no file/);
    await expect(files.read('linked', 'secret.txt')).rejects.toThrow(/has no file/);
    await expect(files.read('no-skill', 'README.md')).resolves.toBe('Nothing here');
  });

  test('reads the folder once, again when that failed', async () => {
    let isThere = false;
    const reading = vi.fn(async (path: string, options: { withFileTypes: true }) => {
      if (!isThere) throw new Error('no such folder');
      return readdir(path, options);
    });
    const files = skillsFromDirectory({ dir, readdir: reading, readFile });

    await expect(files.list()).rejects.toThrow('no such folder');
    isThere = true;
    const first = await files.list();
    const calls = reading.mock.calls.length;

    expect(await files.list()).toBe(first);
    expect(reading).toHaveBeenCalledTimes(calls);
  });

  /** The description of a skill with this frontmatter; its instructions are always "Body". */
  const describedAs = async (frontmatter: string) => {
    const files = skillsFromDirectory({
      dir: 'skills',
      readdir: async (path) => {
        const isRoot = path === 'skills';
        const name = isRoot ? 'one' : 'SKILL.md';
        return [{ name, isDirectory: () => isRoot, isFile: () => !isRoot }];
      },
      readFile: async () => `${frontmatter}\nBody`,
    });
    const [skill] = await files.list();
    const agent = await inAgent(files);
    expect(await agent.load('one')).toEqual({ ok: true, output: 'Body' });
    return skill?.description;
  };

  test('reads the ways in which YAML writes a description', async () => {
    const all: Array<[string, string]> = [
      [
        '---\nname: one\ndescription: Use it when: always\nlicense: MIT\n---',
        'Use it when: always',
      ],
      ['---\r\ndescription:   Windows  \r\n---\r', 'Windows'],
      ['\uFEFF---\ndescription: With a mark\n---', 'With a mark'],
      ['---\ndescription: "A \\"quoted\\" one\\nof two lines"\n---', 'A "quoted" one of two lines'],
      ['---\ndescription: "Wrongly \\quoted"\n---', 'Wrongly \\quoted'],
      ["---\ndescription: 'It''s fine'\n---", "It's fine"],
      ['---\ndescription: >-\n  Folded\n  text\n\n  here\nname: one\n---', 'Folded text here'],
      ['---\ndescription: |\n  Kept\n  lines\n---', 'Kept lines'],
      ['---\ndescription: Goes on\n  over there\nname: one\n---', 'Goes on over there'],
      ['---\ndescription:\n  On its own line\n---', 'On its own line'],
      ['---\nmetadata:\n  description: not this\ndescription: this\n---', 'this'],
    ];

    for (const [frontmatter, description] of all) {
      expect(await describedAs(frontmatter), frontmatter).toBe(description);
    }
  });

  test('names the file of a skill without a description', async () => {
    const message = 'skills/one/SKILL.md needs a description between two lines of ---';

    await expect(describedAs('---\nname: one\n---')).rejects.toThrow(message);
    await expect(describedAs('---\ndescription: ""\n---')).rejects.toThrow(message);
    await expect(describedAs('---\n---')).rejects.toThrow(message);
    await expect(describedAs('# One')).rejects.toThrow(message);
    await expect(describedAs('---\ndescription: never ends')).rejects.toThrow(message);
  });
});
