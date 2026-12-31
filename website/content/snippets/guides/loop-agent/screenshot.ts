// #region tool
import { DependencyLayer, S, Tool } from '@m4trix/core';

const Browser = DependencyLayer.of({ name: 'Browser' }).define<{
  screenshot(
    path: string,
    signal: AbortSignal,
  ): Promise<{ png: Uint8Array; width: number; height: number }>;
}>();

export const screenshot = Tool.of({
  name: 'screenshot',
  description: 'Takes a picture of a page of the shop, to see how it looks',
})
  .input(S.Struct({ path: S.String }))
  .output(S.Struct({ width: S.Number, height: S.Number }))
  .dependsOn(Browser)
  .define(async ({ input, layers, signal }) => {
    const { png, width, height } = await layers.Browser.screenshot(input.path, signal);
    return Tool.result({
      output: { width, height },
      content: [
        { type: 'text', text: `${input.path}, ${width} × ${height} pixels:` },
        { type: 'file', mediaType: 'image/png', data: png },
      ],
    });
  });
// #endregion tool

// #region page
import type { ChatToolPart } from '@m4trix/core/chat';

/** The pictures in a call: only there when the endpoint has `toolFiles: true`. */
export const picturesIn = ({ content = [] }: ChatToolPart): string[] =>
  content.flatMap((part) =>
    part.type === 'file' && part.data ? [`data:${part.mediaType};base64,${part.data}`] : [],
  );
// #endregion page
