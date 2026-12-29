import { cutText, oneLine } from '../text.js';
import { type AnyToolDefinition, Tool } from '../tool.js';
import { asAnswer, ToolDefinitionError } from '../tool-errors.js';
import type { ToolSource } from '../tool-source.js';
import { abortable } from './abortable.js';

/** The file with the instructions of a skill. */
const INSTRUCTIONS = 'SKILL.md';
const MAX_PATH_CHARS = 500;
/** As long as the Agent Skills format lets a description be. */
const MAX_DESCRIPTION_CHARS = 1_024;

/** What the model is told about a skill before it loads it. */
export type SkillSummary = {
  readonly name: string;
  /** What the skill does and when to use it: all that the model goes by. */
  readonly description: string;
};

/** Where {@link skills} gets its skills from: a folder, a database, a list in your code. */
export type SkillFiles = {
  /** The skills there are. Asked before every model call, so keep what is slow to get. */
  list(): ReadonlyArray<SkillSummary> | Promise<ReadonlyArray<SkillSummary>>;
  /**
   * The text of a file of a skill; `SKILL.md` holds the instructions. `path` is relative to the
   * skill, with `/` between folders. Throw when there is no such file: the model gets the message.
   */
  read(skill: string, path: string): string | Promise<string>;
};

/* ─── Paths ─── */

/** The start and the end keep out hidden files, `..`, and what Windows reads as another name. */
const SEGMENT = /^[\p{L}\p{N}_(@+][\p{L}\p{M}\p{N}_()@+=,.& -]*$/u;

/**
 * The folders and the file of a path within a skill; `undefined` for any other path. It names what
 * may be in a path instead of what may not: there are too many ways to write `..`.
 */
function segmentsOf(path: string): ReadonlyArray<string> | undefined {
  const segments = path.replace(/^\.\//, '').split('/');
  const isInside = segments.every((segment) => SEGMENT.test(segment) && !/[. ]$/.test(segment));
  return isInside && path.length <= MAX_PATH_CHARS ? segments : undefined;
}

/* ─── SKILL.md ─── */

/** The YAML between two lines of `---` at the start of the file, and what comes after it. */
function splitFrontmatter(text: string): { readonly yaml: string; readonly body: string } {
  // The first character may be a byte order mark.
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { yaml: '', body: text };
  return { yaml: match[1] ?? '', body: text.slice(match[0].length).replace(/^\s*\n/, '') };
}

/**
 * The description in `yaml`, on one line. This is no YAML parser: it knows the ways in which one
 * writes a text at the top level, and is lenient with a `:` in it, which many skills have.
 */
function descriptionIn(yaml: string): string {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith('description:'));
  if (start === -1) return '';
  const first = (lines[start] as string).slice('description:'.length).trim();
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^\S/.test(line));
  const more = end === -1 ? rest : rest.slice(0, end);
  const isBlock = /^[>|][-+\d]*$/.test(first);
  const text = oneLine([isBlock ? '' : first, ...more].join(' '), MAX_DESCRIPTION_CHARS * 2);
  return oneLine(unquoted(text), MAX_DESCRIPTION_CHARS);
}

function unquoted(text: string): string {
  const inner = text.slice(1, -1);
  if (/^'.*'$/.test(text)) return inner.replace(/''/g, "'");
  if (!/^".*"$/.test(text)) return text;
  try {
    return JSON.parse(text);
  } catch {
    return inner;
  }
}

/* ─── The tools ─── */

/**
 * Skills in the format of [Agent Skills](https://agentskills.io): instructions for a kind of task,
 * which the model loads when it needs them instead of having them all in its prompt.
 *
 * ```ts
 * const writing = skills({
 *   list: () => [{ name: 'release-notes', description: 'How we write release notes' }],
 *   read: (skill, path) => db.skillFile(skill, path),
 * });
 * // in the logic of an agent
 * const all = await tools.with([writing]);
 * ```
 *
 * The model gets two tools. `load_skill` has the names and descriptions in its own description, so
 * your prompt needs nothing about them, and returns the instructions (`SKILL.md` without the
 * frontmatter). `read_skill_file` returns another file of the skill, as text. Nothing is run: to
 * run the scripts of a skill, give the agent a tool for that.
 *
 * `read` is only asked for skills that `list` has, and for plain relative paths: without `..`,
 * a leading `/`, encoded characters, hidden files, or anything but letters, digits, spaces and
 * `_ - . , + = @ & ( )`. Files of more than 100,000 characters are cut.
 *
 * Use skills you trust as you would code: the model does what they say.
 */
export function skills(files: SkillFiles): ToolSource {
  return async ({ signal }) => {
    const all = await abortable(signal, () => files.list());
    if (all.length === 0) return [];
    const names = all.map(({ name }) => name);
    const twice = names.find((name, index) => names.indexOf(name) !== index);
    if (twice !== undefined) {
      throw new ToolDefinitionError('load_skill', `Two skills are named ${JSON.stringify(twice)}`);
    }
    return [loadSkill(files, all, names), readSkillFile(files, names)];
  };
}

const loadSkill = (
  files: SkillFiles,
  all: ReadonlyArray<SkillSummary>,
  names: ReadonlyArray<string>,
): AnyToolDefinition =>
  Tool.fromJsonSchema({
    name: 'load_skill',
    description: [
      'Loads the instructions for a kind of task. When one of these fits what you are asked to ' +
        'do, load it before you start:\n',
      ...all.map(({ name, description }) => {
        return `- ${name}: ${oneLine(description, MAX_DESCRIPTION_CHARS)}`;
      }),
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', enum: names } },
      required: ['name'],
    },
    execute: async ({ input, signal }) => {
      const text = await abortable(signal, () => files.read(String(input.name), INSTRUCTIONS));
      return cutText(splitFrontmatter(text).body);
    },
  });

const readSkillFile = (files: SkillFiles, names: ReadonlyArray<string>): AnyToolDefinition =>
  Tool.fromJsonSchema({
    name: 'read_skill_file',
    description: 'Reads a file that the instructions of a loaded skill refer to.',
    parameters: {
      type: 'object',
      properties: {
        skill: { type: 'string', enum: names },
        path: { type: 'string', description: 'Relative to the skill: "references/forms.md"' },
      },
      required: ['skill', 'path'],
    },
    execute: async ({ input, signal }) => {
      const path = String(input.path);
      const shown = JSON.stringify(oneLine(path));
      const segments = segmentsOf(path);
      if (!segments) throw asAnswer(new Error(`${shown} is not a path inside the skill`));
      const text = await abortable(signal, () =>
        files.read(String(input.skill), segments.join('/')),
      );
      if (text.includes('\0')) throw asAnswer(new Error(`${shown} is not a text file`));
      return cutText(text);
    },
  });

/* ─── From a folder ─── */

/** An entry of a folder, as `readdir` of `node:fs/promises` gives it. */
export type SkillsDirectoryEntry = {
  readonly name: string;
  /** Both are false for a symbolic link. */
  isDirectory(): boolean;
  isFile(): boolean;
};

/** What {@link skillsFromDirectory} takes. */
export type SkillsDirectoryOptions = {
  /** The folder that holds the folders of the skills. */
  readonly dir: string;
  /** `readdir` of `node:fs/promises`, or one that works like it. */
  readonly readdir: (
    path: string,
    options: { withFileTypes: true },
  ) => Promise<ReadonlyArray<SkillsDirectoryEntry>>;
  /** `readFile` of `node:fs/promises`, or one that works like it. */
  readonly readFile: (path: string, encoding: 'utf8') => Promise<string>;
};

/**
 * The skills in a folder, for {@link skills}: every folder in it with a `SKILL.md` that has a
 * `description` in its frontmatter. The name of a skill is the name of its folder.
 *
 * ```ts
 * import { readdir, readFile } from 'node:fs/promises';
 *
 * const ours = skills(skillsFromDirectory({ dir: './skills', readdir, readFile }));
 * ```
 *
 * The list is read once and kept; files are read whenever the model asks. Symbolic links inside
 * `dir` are not followed, as they may lead anywhere (`dir` itself may be one), and hidden folders
 * are passed over. A `SKILL.md` without a description is an error that names the file.
 */
export function skillsFromDirectory(options: SkillsDirectoryOptions): SkillFiles {
  const { dir, readdir, readFile } = options;

  /** Whether each step of the way to a file is a real folder, and the file a real file. */
  const isRealFile = async (segments: ReadonlyArray<string>): Promise<boolean> => {
    let folder = dir;
    for (const [index, segment] of segments.entries()) {
      const entries = await readdir(folder, { withFileTypes: true });
      const entry = entries.find(({ name }) => name === segment);
      const isLast = index === segments.length - 1;
      if (!(isLast ? entry?.isFile() : entry?.isDirectory())) return false;
      folder = `${folder}/${segment}`;
    }
    return true;
  };

  const readSkills = async (): Promise<ReadonlyArray<SkillSummary>> => {
    const entries = await readdir(dir, { withFileTypes: true });
    const names = entries
      .filter((entry) => entry.isDirectory() && segmentsOf(entry.name) !== undefined)
      .map(({ name }) => name)
      .sort();
    const found = await Promise.all(
      names.map(async (name) => {
        if (!(await isRealFile([name, INSTRUCTIONS]))) return [];
        const path = `${dir}/${name}/${INSTRUCTIONS}`;
        const description = descriptionIn(splitFrontmatter(await readFile(path, 'utf8')).yaml);
        if (description === '') {
          throw new Error(`${path} needs a description between two lines of ---`);
        }
        return [{ name, description }];
      }),
    );
    return found.flat();
  };

  let listing: Promise<ReadonlyArray<SkillSummary>> | undefined;
  return {
    list: () => {
      listing ??= readSkills().catch((error: unknown) => {
        listing = undefined;
        throw error;
      });
      return listing;
    },
    read: async (skill, path) => {
      const segments = segmentsOf(`${skill}/${path}`);
      if (!segments || !(await isRealFile(segments))) {
        const what = `The skill ${JSON.stringify(skill)} has no file ${JSON.stringify(path)}`;
        throw asAnswer(new Error(what));
      }
      return readFile(`${dir}/${segments.join('/')}`, 'utf8');
    },
  };
}
