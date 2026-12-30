/** Colours for TypeScript that is written in the browser. The server has shiki (components/site/Code.tsx). */
const TOKENS =
  /('[^']*'|"[^"]*")|(\/\/.*$)|\b(import|from|export|const|await|async|as|type|new|return)\b|([A-Za-z_]\w*)(?=\()/g;

export function highlight(line: string): string {
  return escapeHtml(line).replace(TOKENS, (token, string, comment, keyword) => {
    if (string) return `<span class="s">${token}</span>`;
    if (comment) return `<span class="c">${token}</span>`;
    return `<span class="${keyword ? 'k' : 'f'}">${token}</span>`;
  });
}

export const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
