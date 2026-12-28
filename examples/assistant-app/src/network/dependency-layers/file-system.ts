import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DependencyLayer } from '@m4trix/core';

export type FileSystemEntry = {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'other';
};

export const FileSystem = DependencyLayer.of({ name: 'FileSystem' }).define<{
  readTextFile: (path: string) => Promise<string>;
  writeTextFile: (path: string, contents: string) => Promise<void>;
  listDirectory: (path: string) => Promise<FileSystemEntry[]>;
  fileExists: (path: string) => Promise<boolean>;
}>();

/** The files under `root`. Refuses paths that lead out of it. */
export function fileSystemIn(root: string): Parameters<typeof FileSystem.make>[0] {
  const resolvePath = (path: string): string => {
    const target = resolve(root, path);
    const fromRoot = relative(root, target);
    if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) {
      throw new Error(`Path is outside filesystem root: ${path}`);
    }
    return target;
  };

  return {
    readTextFile: async (path) => readFile(resolvePath(path), 'utf8'),
    writeTextFile: async (path, contents) => {
      const target = resolvePath(path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents, 'utf8');
    },
    listDirectory: async (path) => {
      const directory = resolvePath(path);
      const entries = await readdir(directory, { withFileTypes: true });
      return entries.map((entry) => ({
        name: entry.name,
        path: relative(root, join(directory, entry.name)),
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
      }));
    },
    fileExists: async (path) => {
      const found = await stat(resolvePath(path)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      return found !== undefined;
    },
  };
}
