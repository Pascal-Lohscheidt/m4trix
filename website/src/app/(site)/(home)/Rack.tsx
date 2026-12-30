import { Dock, Tile } from '@/components/site/Icon';
import { QUESTIONS, RUNS_PER_SERVER } from './questions';

const STEPS = [1, 2, 3, 4, 5];
const SERVERS = [0, 1, 2].map((server) => ({
  number: server + 1,
  runs: Array.from({ length: RUNS_PER_SERVER }, (_, i) => ({
    question: QUESTIONS[(server * RUNS_PER_SERVER + i) % QUESTIONS.length],
    step: (i * 2 + server) % 5,
  })),
}));

/**
 * Three servers with the runs they work on, and the five steps of one run around them.
 * `motion/rack.ts` lets them work, and a click kills one.
 */
export function Rack() {
  return (
    <section
      className="rack"
      aria-label="Three servers with the runs they work on. Click one to kill it"
    >
      <Dock className="l1" turn={-14}>
        <Tile icon="model" look="on" />
      </Dock>
      <Dock className="l2" turn={11}>
        <Tile icon="find" look="on" />
      </Dock>
      <Dock className="l3" turn={-7}>
        <Tile icon="model" look="on" />
      </Dock>
      <Dock className="l4" turn={16}>
        <Tile icon="refund" />
      </Dock>
      <Dock className="l5" turn={-10}>
        <Tile icon="answer" />
      </Dock>
      {SERVERS.map(({ number, runs }) => (
        // biome-ignore lint/a11y/useSemanticElements: a button may not contain a list
        <div
          key={number}
          className="server"
          tabIndex={0}
          role="button"
          aria-label={`Kill server ${number}`}
        >
          <p>
            Server {number}
            <em>{RUNS_PER_SERVER} runs</em>
          </p>
          <ul>
            {runs.map(({ question, step }) => (
              <li key={question} className="run" data-step={step}>
                <span>{question}</span>
                <i>
                  {STEPS.map((n) => (
                    <u key={n} className={stepLook(n - 1, step)} />
                  ))}
                </i>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <p className="hint">
        Click a server.
        <br />
        It’s fine.
      </p>
    </section>
  );
}

const stepLook = (n: number, step: number) => {
  if (n < step) return 'd';
  return n === step ? 'n' : undefined;
};
