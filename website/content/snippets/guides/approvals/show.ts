// #region show
/** The input of a call as text in which nothing is hidden. */
export const inputAsText = (input: unknown): string =>
  JSON.stringify(input)
    // What nobody sees, or what turns the direction of the text around.
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (it) => `\\u{${it.codePointAt(0)?.toString(16)}}`)
    // Many spaces, which would move the rest out of sight.
    .replace(/\s{10,}/gu, (it) => `[${it.length} spaces]`);
// #endregion show
