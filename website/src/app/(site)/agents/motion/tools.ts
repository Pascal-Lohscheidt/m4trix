import { highlight } from '@/lib/site/code';
import type { Kit } from '@/lib/site/kit';
import { SERVERS } from '../servers';

const variable = (server: string) =>
  server.charAt(0).toLowerCase() + server.slice(1).replace(' ', '');
const lineFor = (server: string) => `        ${highlight(`mcpTools(${variable(server)}),`)}`;

/** 152 tools: adds MCP servers one after the other, and shows what their tools cost. */
export function startTools(kit: Kit) {
  const code = kit.$('#network-tools code');
  const first = kit
    .$$('#network-tools .l')
    .find((line) => line.textContent?.includes('mcpTools')) as HTMLElement;
  const buttons = kit.$$('.mcp-servers button');
  const [all, search] = kit.$$('.tokens').map((bar) => ({
    bar,
    tokens: bar.querySelector('b') as HTMLElement,
    label: bar.querySelector('span') as HTMLElement,
  }));
  const most = SERVERS.at(-1)?.all ?? 1;

  const show = (index: number) => {
    const sum = SERVERS[index];
    if (!sum || !all || !search) return;
    for (const line of code.querySelectorAll('.more')) line.remove();
    first.insertAdjacentHTML(
      'afterend',
      SERVERS.slice(1, index + 1)
        .map(({ server }) => `<span class="l more">${lineFor(server)}</span>`)
        .join(''),
    );
    buttons.forEach((button, i) => {
      button.classList.toggle('now', i <= index);
      button.setAttribute('aria-pressed', String(i <= index));
    });
    const write = ({ bar, tokens }: typeof all, value: number) => {
      bar.style.setProperty('--v', String(value / most));
      tokens.textContent = `${value.toLocaleString('en')} tokens`;
    };
    write(all, sum.all);
    write(search, sum.search);
    all.label.textContent = `All ${sum.tools} tools`;
  };
  buttons.forEach((button, i) => {
    button.addEventListener('click', () => show(i), { signal: kit.signal });
  });
  show(SERVERS.length - 1);
}
