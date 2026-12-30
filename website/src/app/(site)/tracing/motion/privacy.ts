import type { Kit } from '@/lib/site/kit';

export function startPrivacy(kit: Kit) {
  startFolder(kit);
  startFiles(kit);
}

/** The first screen: the black bars close, then the pages go into the box. */
function startFolder(kit: Kit) {
  const folder = kit.$('.folder');
  const sheets = kit.$$('.folder .sheet');
  const bars = kit.$$('.folder .pd');
  kit.choose(
    sheets,
    (index) => {
      sheets.forEach((sheet, i) => {
        sheet.classList.toggle('up', i === index);
        const behind = i < index ? i : sheets.length - 1 - i;
        sheet.style.zIndex = String(i === index ? 5 : 1 + behind);
      });
    },
    2,
  );

  if (kit.still) {
    for (const bar of bars) bar.classList.add('cut');
    return;
  }
  folder.classList.add('wait');
  kit.seen(
    folder,
    () => {
      bars.forEach((bar, i) => {
        kit.after(700 + i * 170, () => bar.classList.add('cut'));
      });
      kit.after(900 + bars.length * 170, () => folder.classList.remove('wait'));
    },
    0.3,
  );
}

/** The ten files of one run, recorded with and without `redact`. */
function startFiles(kit: Kit) {
  const papers = kit.$('.papers');
  const bars = kit.$$('.papers .pd');
  const count = kit.$('.places');
  const buttons = kit.$$('.pii .seg button');
  let started = false;
  let round = 0;

  const choose = kit.choose(
    buttons,
    (index) => {
      const redact = index === 1;
      const now = ++round;
      kit.$('.places span').textContent = redact
        ? 'places with personal data. Same run, same 10 files.'
        : 'places with a name, email, phone or card number, in 10 files.';
      papers.classList.toggle('open', !redact);
      const cut = (bar: HTMLElement) => {
        if (now !== round) return;
        bar.classList.toggle('cut', redact);
        const left = bars.filter((el) => !el.classList.contains('cut')).length;
        kit.$('.places b').textContent = String(left);
        count.classList.toggle('ok', left === 0);
      };
      bars.forEach((bar, i) => {
        if (kit.still || !started) cut(bar);
        else kit.after(i * 55, () => cut(bar));
      });
      started = true;
    },
    kit.still ? 1 : 0,
  );
  if (kit.still) return;

  // it starts with what is in the files without `redact`, and then switches it on
  let used = false;
  for (const button of buttons) {
    button.addEventListener(
      'click',
      () => {
        used = true;
      },
      { signal: kit.signal },
    );
  }
  kit.seen(
    papers,
    () =>
      kit.after(1300, () => {
        if (!used) choose(1);
      }),
    0.35,
  );
}
