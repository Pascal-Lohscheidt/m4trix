import { S, Tool } from '@m4trix/core';
import { FileSystem } from '../dependency-layers/file-system.js';

/** Of longer files the model gets the beginning. */
const MAX_LENGTH = 12_000;

const Path = S.String.annotate({ description: 'Path under the configured filesystem root' });

const listDirectory = Tool.of({
  name: 'listDirectory',
  description:
    'List files and folders in a directory under the configured filesystem root. Use "." for the root directory.',
})
  .input(S.Struct({ path: Path }))
  .output(
    S.Struct({
      entries: S.Array(
        S.Struct({
          name: S.String,
          path: S.String,
          type: S.Literals(['file', 'directory', 'other']),
        }),
      ),
    }),
  )
  .dependsOn(FileSystem)
  .define(async ({ input, layers }) => ({
    entries: await layers.FileSystem.listDirectory(input.path),
  }));

const readTextFile = Tool.of({
  name: 'readTextFile',
  description: 'Read a UTF-8 text file under the configured filesystem root.',
})
  .input(S.Struct({ path: Path }))
  .output(S.Struct({ content: S.String, truncated: S.Boolean }))
  .dependsOn(FileSystem)
  .define(async ({ input, layers }) => {
    const content = await layers.FileSystem.readTextFile(input.path);
    return { content: content.slice(0, MAX_LENGTH), truncated: content.length > MAX_LENGTH };
  });

const writeTextFile = Tool.of({
  name: 'writeTextFile',
  description:
    'Write UTF-8 text to a file under the configured filesystem root, creating parent directories as needed.',
})
  .input(S.Struct({ path: Path, contents: S.String }))
  .output(S.Struct({ written: S.Boolean }))
  .dependsOn(FileSystem)
  .define(async ({ input, layers }) => {
    await layers.FileSystem.writeTextFile(input.path, input.contents);
    return { written: true };
  });

const fileExists = Tool.of({
  name: 'fileExists',
  description: 'Check whether a file or directory exists under the configured filesystem root.',
})
  .input(S.Struct({ path: Path }))
  .output(S.Struct({ exists: S.Boolean }))
  .dependsOn(FileSystem)
  .define(async ({ input, layers }) => ({
    exists: await layers.FileSystem.fileExists(input.path),
  }));

export const fileSystemTools = [listDirectory, readTextFile, writeTextFile, fileExists] as const;
