import type { Kit } from '@/lib/site/kit';
import { type Agent, monthlyBill } from '../price';

const AGENTS: Agent[] = ['m4trix', 'langGraph'];

/** From 1,000 runs a month to a million, and what they cost. */
export function startPrice(kit: Kit) {
  const slider = kit.$<HTMLInputElement>('#runs-month');
  let agent: Agent = 'm4trix';

  const show = () => {
    const position = Number(slider.value);
    const exact = 10 ** (3 + position / 10);
    const step = 10 ** Math.floor(Math.log10(exact) + 1e-9);
    const runs = (Math.round(exact / step) * step).toLocaleString('en');
    const bill = monthlyBill(agent, Math.round(exact / step) * step);
    kit.$('.dial b').textContent = runs;
    kit.$('.aws').textContent = bill.aws;
    kit.$('.disk').textContent = bill.disk;
    slider.style.setProperty('--p', `${(position / Number(slider.max)) * 100}%`);
    slider.setAttribute('aria-valuetext', `${runs} runs a month`);
  };
  slider.addEventListener('input', show, { signal: kit.signal });
  kit.choose(kit.$$('.dial .seg button'), (index) => {
    agent = AGENTS[index] ?? 'm4trix';
    show();
  });
}
