import { animate } from 'animejs';
import { element, type Kit } from '@/lib/site/kit';

/** `d` done, `n` now, `.` not yet */
type Steps = string;

/** The phone of a customer. The conversation is one, the servers behind it change. */
class Phone {
  private readonly server: HTMLElement;
  private body: (HTMLElement | null)[] = [];
  private job: HTMLElement | null = null;
  private steps: HTMLElement | null = null;

  constructor(
    private readonly el: HTMLElement,
    private readonly still: boolean,
  ) {
    this.server = el.querySelector('header span') as HTMLElement;
  }

  clear() {
    for (const part of this.body) part?.remove();
    this.body = [];
    this.job = this.steps = null;
    this.on('');
  }

  private add<T extends HTMLElement>(part: T): T {
    this.body.push(part);
    this.el.append(part);
    return part;
  }

  /** The server that has the conversation now. */
  on(server: string, dead = false) {
    this.server.textContent = server;
    this.server.className = dead ? 'off' : '';
  }

  say(html: string, look: '' | 'me' | 'hi' = '') {
    const message = element('p', `m ${look}`.trim(), html);
    this.body.push(message);
    // the job and the steps stay at the bottom
    this.el.insertBefore(message, this.job ?? this.steps);
    if (!this.still) {
      animate(message, { opacity: [0, 1], y: [14, 0], duration: 420, ease: 'outExpo' });
    }
    return message;
  }

  line(text: string) {
    const line = element('p', 'd', text);
    this.body.push(line);
    this.el.insertBefore(line, this.job ?? this.steps);
    return line;
  }

  working(percent: number, where: string) {
    this.job ??= this.add(element('div', 'job', '<b>research</b><span></span><i></i>'));
    const [, server, bar] = this.job.children as unknown as HTMLElement[];
    if (server) server.textContent = where;
    bar?.style.setProperty('--p', `${percent}%`);
  }

  at(steps: Steps) {
    this.steps ??= this.add(element('div', 'steps', '<u></u>'.repeat(5)));
    [...this.steps.children].forEach((square, i) => {
      const step = steps[i] ?? '.';
      square.className = step === '.' ? '' : step;
    });
  }
}

/** What happens at one moment. Null: nothing. */
type Moment = ((phone: Phone) => void) | null;

const pause = (moments: number): Moment[] => Array.from({ length: moments }, () => null);

const later: Moment[] = [
  (phone) => {
    phone.on('Server 1');
    phone.say('Find me a first edition of Dune.', 'me');
  },
  (phone) => {
    phone.say('I’m asking four sellers. This takes a few minutes.');
    phone.working(6, 'Server 1');
  },
  (phone) => phone.working(22, 'Server 1'),
  (phone) => {
    phone.say('OK. Where is order 1042?', 'me');
    phone.working(34, 'Server 1');
  },
  (phone) => {
    phone.say('On its way. It arrives Friday.');
    phone.working(44, 'Server 1');
  },
  (phone) => {
    phone.on('Server 1 killed', true);
    phone.working(44, 'no server');
  },
  null,
  (phone) => {
    phone.on('Server 2');
    phone.working(58, 'Server 2');
  },
  (phone) => phone.working(80, 'Server 2'),
  (phone) => {
    phone.working(100, 'done');
    phone.say('Found two. The cheaper one is 180 €.', 'hi');
  },
  ...pause(3),
];

function wait(): Moment[] {
  let question: HTMLElement;
  let days: HTMLElement;
  return [
    (phone) => {
      phone.on('Server 1');
      phone.say('Order 1042 arrived torn.', 'me');
    },
    null,
    (phone) => {
      question = phone.say(
        'Refund 39 € for order 1042?<span class="ya"><u class="y">Approve</u><u>Decline</u></span>',
      );
    },
    null,
    (phone) => {
      phone.on('no server needed');
      days = phone.line('1 day later');
    },
    ...Array.from({ length: 10 }, (_, i) => () => {
      days.textContent = `${i + 2} days later`;
    }),
    (phone) => {
      question.querySelector('.y')?.classList.add('on');
      phone.on('Server 3');
    },
    null,
    (phone) => {
      phone.say('Done. 39 € are on their way.', 'hi');
    },
    ...pause(5),
  ];
}

const steer: Moment[] = [
  (phone) => {
    phone.on('Server 2');
    phone.say('Cancel order 1042.', 'me');
    phone.at('n....');
  },
  (phone) => phone.at('dn...'),
  (phone) => {
    phone.say('Sorry, I mean 1043.', 'me');
  },
  (phone) => phone.at('ddn..'),
  (phone) => phone.at('dddn.'),
  (phone) => phone.at('ddddn'),
  (phone) => {
    phone.at('ddddd');
    phone.say('Order 1043 is cancelled. 1042 is still coming.', 'hi');
  },
  ...pause(3),
];

function reload(): Moment[] {
  let answer: HTMLElement;
  const write = (text: string) => () => {
    answer.textContent = text;
  };
  return [
    (phone) => {
      phone.on('Server 1');
      phone.say('Which Le Guin should I read first?', 'me');
      phone.at('n....');
    },
    (phone) => {
      answer = phone.say('Start with');
      phone.at('ddddn');
    },
    write('Start with The Left Hand'),
    write('Start with The Left Hand of Dark…'),
    (phone) => {
      phone.line('Page reloaded');
      phone.on('Server 2');
    },
    null,
    (phone) => {
      answer = phone.say('…ness.', 'hi');
    },
    write('…ness. Then The'),
    (phone) => {
      write('…ness. Then The Dispossessed.')();
      phone.at('ddddd');
    },
    ...pause(4),
  ];
}

export function startChats(kit: Kit) {
  const play = (name: string, ms: number, moments: Moment[]) => {
    const el = kit.$(`.ph[data-chat=${name}]`);
    const phone = new Phone(el, kit.still);
    kit.every(el, ms, (step) => {
      if (step < 0) {
        for (const moment of moments) moment?.(phone);
        return;
      }
      const now = step % moments.length;
      if (now === 0) phone.clear();
      moments[now]?.(phone);
    });
  };
  play('later', 1050, later);
  play('wait', 620, wait());
  play('steer', 1050, steer);
  play('reload', 900, reload());
}
