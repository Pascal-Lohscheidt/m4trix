import type { Metadata } from 'next';
import Link from 'next/link';
import { Code } from '@/components/site/Code';
import { CopyButton } from '@/components/site/CopyButton';
import { Icon } from '@/components/site/Icon';
import { vars } from '@/components/site/vars';
import type { IconName } from '@/lib/site/icons';
import { AFTER_KILL, LIST, LONGEST_LIST, LONGEST_RUN, SPEED } from './benchmarks';
import { Main } from './Main';
import { monthlyBill } from './price';
import { END, STEPS } from './recorded-run';
import { FILES, type Personal, splitPersonal } from './redacted';
import './tracing.css';
import { ANSWER, CORRECTED, QUESTION } from './training';

export const metadata: Metadata = {
  title: { absolute: 'm4trix Tracing: free tracing on your own servers' },
  description:
    'Record every model and tool call of your agents and keep the data. Free, MIT, with redaction before anything is stored. Works with m4trix and LangGraph.',
  alternates: { canonical: '/tracing' },
};

export default function TracingPage() {
  const bill = monthlyBill('m4trix', 100_000);
  return (
    <Main>
      <header className="top with-folder">
        <h1>
          Where do your
          <br />
          <span className="in">traces go?</span>
        </h1>
        <div className="say">
          <p className="lead">
            <b>To your servers.</b> m4trix records every model and tool call of your agents. You
            host it, no tracing company gets your customers' data, and it costs nothing.
          </p>
          <div className="btns">
            <Link className="btn" href="/docs/tracing/quick-start">
              Record your first run
            </Link>
            <CopyButton command="npm install @m4trix/tracing" />
          </div>
          <p className="fine">MIT, no account, no licence key, alpha.</p>
        </div>
        <section
          className="folder"
          aria-label="Four pages of a recorded run. The personal data in them is blacked out. Click one to pull it out"
        >
          <div className="folder-back" />
          <button type="button" className="sheet">
            <b>what the customer wrote</b>
            <p>
              I am <Private kind="email">mia@example.com</Private>. I paid with{' '}
              <Private kind="card">4242 4242 4242 4242</Private> and want my money back.
            </p>
          </button>
          <button type="button" className="sheet">
            <b>find_customer, input</b>
            <p>
              email: <Private kind="email">mia@example.com</Private>
            </p>
          </button>
          <button type="button" className="sheet">
            <b>find_customer, output</b>
            <p>
              customer: <Private kind="name">Mia Berger</Private>
              <br />
              email: <Private kind="email">mia@example.com</Private>
              <br />
              phone: <Private kind="phone">+49 30 23125 014</Private>
              <br />
              orders: A-2207
            </p>
          </button>
          <button type="button" className="sheet">
            <b>what the agent answered</b>
            <p>Order A-2207 goes back to the card it was paid with.</p>
          </button>
          <div className="folder-front">
            <b>Your storage</b>
            <span>a folder, or your S3 and DynamoDB</span>
          </div>
        </section>
      </header>

      <section className="sec pii">
        <div className="head">
          <h2>
            Redacted before
            <br />
            <span className="in">it is stored.</span>
          </h2>
        </div>
        <div className="redaction">
          <div className="how">
            <p className="lead">
              Give the tracer a <code>redact</code> function. It sees every input, output and event
              before anything is written.
            </p>
            <fieldset className="seg" aria-label="The same run, recorded twice">
              <button type="button">redact off</button>
              <button type="button">redact on</button>
            </fieldset>
            <p className="places" aria-live="polite">
              <b>0</b>
              <span />
            </p>
            <div className="panel src">
              <Code>{`
const hide = (key, value) =>
  key === 'customer' ? '[name]' : value;

const tracer = Tracer.from(store, {
  redact: (payload) =>
    JSON.parse(
      JSON.stringify(payload, hide)
        .replace(/[\\w.]+@[\\w.]+\\w/g, '[email]')
        .replace(/\\d{4}( \\d{4}){3}/g, '[card]')
        .replace(/\\+\\d[\\d ]{9,}\\d/g, '[phone]'),
    ),
});
`}</Code>
            </div>
            <p className="fine">
              Metadata, step names, tags and error messages do not go through it. Keep personal data
              out of them yourself.
            </p>
          </div>
          <Papers />
        </div>
      </section>

      <section className="sec free">
        <div className="head">
          <h2>
            $0 a trace.
            <br />
            <span className="in">$0 a seat.</span>
          </h2>
          <p className="lead">
            m4trix costs nothing to use. What you pay is your own AWS bill, or some disk.
          </p>
        </div>
        <div className="dial">
          <label htmlFor="runs-month">
            <b>100,000</b>
            <span>runs a month</span>
          </label>
          <input id="runs-month" type="range" min="0" max="30" step="1" defaultValue="20" />
          <fieldset className="seg" aria-label="Which agent">
            <button type="button">m4trix agent</button>
            <button type="button">LangGraph</button>
          </fieldset>
        </div>
        <ul className="bill" aria-live="polite">
          <li>
            <small>To us</small>
            <b>$0</b>
            <span>MIT. No account, no licence key.</span>
          </li>
          <li>
            <small>To AWS, with S3 and DynamoDB</small>
            <b className="aws">{bill.aws}</b>
            <span>Writes, and 30 days of storage.</span>
          </li>
          <li>
            <small>Or a folder on a disk</small>
            <b className="disk">{bill.disk}</b>
            <span>For the runs of one month.</span>
          </li>
        </ul>
        <p className="fine">
          One run is 10 model calls and 9 tool calls. Counted with the real adapters and the list
          prices of us-east-1, December 2026.
        </p>
      </section>

      <section className="sec host">
        <div className="head">
          <h2>
            One process.
            <br />
            <span className="in">113 MB.</span>
          </h2>
          <p className="lead">
            The tracer is a library in your app. To look at runs you start the viewer, and it is up
            in a quarter of a second.
          </p>
        </div>
        <ul className="piles">
          <Pile
            className="me"
            name="m4trix"
            note="Free, MIT."
            parts={[
              { name: 'Viewer', icon: 'mark' },
              { name: 'A folder', icon: 'folder', note: 'or S3 and DynamoDB' },
            ]}
          />
          <Pile
            turn={1}
            name="Langfuse"
            note="Free, MIT. At least 4 cores and 16 GB for a small one."
            parts={[{ name: 'Web' }, { name: 'Worker' }, ...STORES]}
          />
          <Pile
            turn={2}
            name="LangSmith"
            note="An add-on to the Enterprise plan. 16 cores and 64 GB recommended."
            parts={[{ name: 'LangSmith', note: 'licence key' }, ...STORES]}
          />
        </ul>
        <p className="fine">
          Both do much more: users, roles, dashboards, prompt management. If you need that, take
          them. From the <a href="https://langfuse.com/self-hosting">Langfuse</a> and{' '}
          <a href="https://docs.langchain.com/langsmith/kubernetes">LangSmith</a> docs, December
          2026.
        </p>
      </section>

      <section className="sec bench">
        <div className="head">
          <h2>
            We timed it.
            <br />
            <span className="in">Then killed it.</span>
          </h2>
        </div>
        <div className="race">
          <div className="race-top">
            <h3>The same run, with and without tracing</h3>
            <button className="btn g" type="button">
              Run again
            </button>
          </div>
          <div className="rows big">
            {SPEED.map(({ agent, without, withTracing }) => (
              <div key={agent} className="agent-rows">
                <h4>{agent}</h4>
                <Row label="without" parts={[['off', without / 1300]]} value={ms(without)} />
                <Row
                  label="with tracing"
                  parts={[['on', withTracing / 1300]]}
                  value={ms(withTracing)}
                />
              </div>
            ))}
          </div>
          <p>
            A whole run of a m4trix agent takes 3 ms longer. LangGraph takes 20 ms longer for each
            model call, because a step waits until its files are written.
          </p>
        </div>
        <div className="pair">
          <div>
            <h3>kill -9 in the middle</h3>
            <div className="rows kill">
              {AFTER_KILL.map(({ agent, after, lost }) => (
                <Row
                  key={`${agent} ${after}`}
                  label={agent}
                  note={`after ${after} s`}
                  parts={[
                    ['on', (after - lost) / LONGEST_RUN],
                    ['bad', lost / LONGEST_RUN],
                  ]}
                  value={`${lost.toFixed(1)} s lost`}
                />
              ))}
            </div>
            <p>
              Six runs, all six traces were there. The last seconds were lost. The tracer writes
              every 5 seconds, and you can change that.
            </p>
          </div>
          <div>
            <h3>The newest 50 runs out of</h3>
            <div className="rows list">
              {LIST.map(({ runs, time }) => (
                <Row
                  key={runs}
                  label={runs.toLocaleString('en')}
                  parts={[['on', time / LONGEST_LIST]]}
                  value={`${time} s`}
                />
              ))}
            </div>
            <p>
              The viewer reads the whole folder each time. For more runs than that, use DynamoDB.
            </p>
          </div>
        </div>
        <p className="fine">
          One run is 10 model calls and 9 tool calls, 5 at once, median. Linux containers with 2
          CPUs on one laptop, and a script in place of the model. 30 December 2026, tracing 0.16.0,
          viewer 0.25.0, LangGraph 1.8.2.
        </p>
      </section>

      <section className="sec view">
        <div className="head">
          <h2>
            It runs on
            <br />
            <span className="in">localhost.</span>
          </h2>
          <p className="lead">
            The viewer opens a run in 2 ms, and its page loads nothing from outside. We ran it with
            the network switched off.
          </p>
          <CopyButton command="npx @m4trix/trace-viewer --path ./.traces" />
        </div>
      </section>
      <section className="reel" aria-label="The trace viewer, closer and closer">
        <div className="hold">
          <div className="shot">
            <img
              src="/screens/trace-viewer.webp"
              loading="lazy"
              decoding="async"
              width="2880"
              height="1720"
              alt="The m4trix trace viewer with the run called returns. The step get_order is red: orders API did not answer in 1500 ms."
            />
          </div>
          <fieldset className="zooms" aria-label="Look closer">
            <button type="button" className="now">
              The whole run
            </button>
            <button type="button">The step that failed</button>
            <button type="button">What went in</button>
            <button type="button">Where the time went</button>
          </fieldset>
        </div>
      </section>

      <section className="sec ask">
        <div className="head">
          <h2>
            Ask Claude Code
            <br />
            <span className="in">why.</span>
          </h2>
          <p className="lead">
            The local viewer is an MCP server with 18 tools. Your coding agent can search runs,
            compare two and point at the step that failed.
          </p>
        </div>
        <div className="hero">
          <div className="chat">
            <p className="me">{QUESTION}</p>
            <p className="bot">{ANSWER}</p>
          </div>
          <div className="slot">
            <Tape />
          </div>
          <div className="trace-controls">
            <fieldset className="seg" aria-label="Go to a moment">
              <button type="button">The timeout</button>
              <button type="button">The old order</button>
              <button type="button">The answer</button>
            </fieldset>
          </div>
          <div className="read">
            <div className="what" aria-live="polite" />
            <dl className="knew">
              <dt>Topic</dt>
              <dd />
              <dt>Order</dt>
              <dd />
              <dt>Delivered</dt>
              <dd />
              <dt>May go back</dt>
              <dd />
            </dl>
          </div>
        </div>
        <figure className="panel term tilted">
          <p className="cmd">
            claude mcp add --transport http m4trix-traces http://127.0.0.1:4319/mcp
          </p>
          <p className="you">Why did we refuse the return of the desk lamp?</p>
          <pre className="code out">
            {ANALYSIS.map((line) => (
              <span key={line} className={`l ${lookOf(line)}`.trim()}>
                {line || ' '}
              </span>
            ))}
          </pre>
        </figure>
      </section>

      <section className="sec train">
        <div className="head">
          <h2>
            Fix it once.
            <br />
            <span className="in">Train on it.</span>
          </h2>
          <p className="lead">
            Correct a wrong answer in the viewer, mark it free of personal data, and export it as
            fine-tuning data.
          </p>
        </div>
        <div className="trn rise">
          <ol>
            <li>
              <button type="button">
                <i>1</i>
                <b>Correct it</b>
                <span>A person writes what the model should have said.</span>
              </button>
            </li>
            <li>
              <button type="button">
                <i>2</i>
                <b>Clear it</b>
                <span>A person says that no personal data is left.</span>
              </button>
            </li>
            <li>
              <button type="button">
                <i>3</i>
                <b>Export it</b>
                <span>One line of JSON for each answer, ready for fine-tuning.</span>
              </button>
            </li>
          </ol>
          <div className="tcard panel">
            <div className="tq">
              <small>The customer</small>
              <p>{QUESTION}</p>
            </div>
            <div className="ta">
              <small>The answer</small>
              <p className="was">{ANSWER}</p>
              <p className="new">{CORRECTED}</p>
            </div>
            <div className="tag">
              <span>Personal data</span>
              <b />
            </div>
          </div>
          <div className="tout panel">
            <p className="cmdl mono">{"exportDataset(calls, { format: 'openai-sft-jsonl' })"}</p>
            <p className="ver" aria-live="polite">
              <b />
              <span />
            </p>
            <pre className="code" />
          </div>
        </div>
        <p className="fine tnote">
          The messages and the file come from the real export, run on the recorded trace of this
          page. It is made for the case that you train a model of your own.
        </p>
      </section>

      <section className="sec start split">
        <div className="head">
          <h2>
            One callback
            <br />
            <span className="in">for LangGraph.</span>
          </h2>
          <p className="lead">
            LangGraph and LangChain take the tracer as a callback, and m4trix as an option. Your own
            code starts and ends runs by hand.
          </p>
        </div>
        <div>
          <fieldset className="tabs" aria-label="What to record">
            <button type="button" className="now">
              LangGraph
            </button>
            <button type="button">m4trix</button>
            <button type="button">Your own code</button>
            <button type="button">OpenTelemetry</button>
          </fieldset>
          <div className="panel src tilted">
            <Code>{`
const path = './.traces';
const tracer = Tracer.from(
  TraceStore.of({
    structureStoreAdapter: new FsStructureStoreAdapter({ path }),
    payloadStoreAdapter: new FsPayloadStoreAdapter({ path }),
  }),
);

await graph.invoke(input, { callbacks: [tracer] });
`}</Code>
            <Code hidden>{`
const network = AgentNetwork.setup(setup, {
  networkTracer: toM4trixTracer(tracer, { name: 'support' }),
});
`}</Code>
            <Code hidden>{`
const request = tracer.startRun({ type: 'chain', name: 'POST /chat', input: body });
const lookup = tracer.startRun({ type: 'tool', name: 'crm.lookup', parentRunId: request.runId });

await lookup.end({ output: customer });
await request.end({ output: reply });
`}</Code>
            <Code hidden>{`
const structureStoreAdapter = withOtlpExport(
  new FsStructureStoreAdapter({ path: './.traces' }),
  new OtlpHttpExporter({ url: 'http://localhost:4318/v1/traces', serviceName: 'support-api' }),
);
`}</Code>
          </div>
        </div>
      </section>

      <section className="sec">
        <div className="qa">
          <h2>Questions</h2>
          <div>
            <details>
              <summary>Does it slow my agent down?</summary>
              <p>
                A run of a m4trix agent took 1,120 ms without tracing and 1,123 ms with it.
                LangGraph waits until the files of each step are written, which is 20 ms for each
                model call. In the same test LangSmith added 5 ms and Langfuse 3 ms for each call.
                They wrote to a local server that answers at once.
              </p>
            </details>
            <details>
              <summary>Can I keep customer data out of the traces?</summary>
              <p>
                Yes, with a <span className="mono">redact</span> function. In our test it took 21
                places with personal data down to 0. It is a plain function that has to answer at
                once, so it cannot ask another service. If it throws, the payload is not stored.
                Metadata, step names, tags and error messages do not go through it.
              </p>
            </details>
            <details>
              <summary>Does anything leave my servers?</summary>
              <p>
                Only what you send: to your own S3 and DynamoDB, to an OpenTelemetry backend, or to
                a model provider when you click "New AI profile" in the viewer, which sends samples
                of your payloads. We ran tracer and viewer in a container without a network, and
                both worked.
              </p>
            </details>
            <details>
              <summary>Who can open the viewer?</summary>
              <p>
                Whoever sits at that machine. It listens on localhost and has no login. To share it
                with your team, put it behind a login of your own.
              </p>
            </details>
            <details>
              <summary>How do I delete the data of one customer?</summary>
              <p>
                Each run is one folder, so you delete the folders of that customer. If you record
                user ids, you find the runs by user id. On AWS, runs can also expire after a number
                of days that you choose.
              </p>
            </details>
            <details>
              <summary>What do I give up against a hosted platform?</summary>
              <p>
                Users, roles, dashboards, prompt management, and somebody to call. Tracing is also
                in alpha, and minor releases still change things, so pin the versions. Upgrade
                Tracing and the viewer together.
              </p>
            </details>
            <details>
              <summary>Can I use it next to LangSmith or Langfuse?</summary>
              <p>
                Yes. It is one more callback for LangGraph and LangChain. For example, use a folder
                on every laptop and the platform in production.
              </p>
            </details>
            <details>
              <summary>I already have OpenTelemetry. Why this?</summary>
              <p>
                Tracing keeps full prompts and answers in your store, and sends the spans to your
                backend, with models, token counts and errors. If you only need the spans, an
                OpenTelemetry library is enough.
              </p>
            </details>
            <details>
              <summary>What if I do not use AWS?</summary>
              <p>
                A folder works anywhere, and there are adapters for S3 and DynamoDB. For another
                cloud you write an adapter. The docs have a walkthrough for Azure.
              </p>
            </details>
            <details>
              <summary>Are the runs on this page real?</summary>
              <p>
                They are recordings of real processes. The shop and the customer are made up, and a
                script plays the model. The steps, times, files and errors are what Tracing wrote
                down.
              </p>
            </details>
          </div>
        </div>
      </section>

      <section className="end">
        <h2>
          Record one run.
          <br />
          <span className="in">Keep it.</span>
        </h2>
        <div className="btns">
          <Link className="btn" href="/docs/tracing/quick-start">
            Record your first run
          </Link>
          <CopyButton command="npm install @m4trix/tracing" />
        </div>
        <div className="pile" aria-hidden />
      </section>
    </Main>
  );
}

const ms = (value: number) => `${value.toLocaleString('en')} ms`;

function Private({ kind, children }: { kind: Personal; children: string }) {
  return (
    <span className="pd" data-k={kind}>
      {children}
    </span>
  );
}

const TURNS = [-1.6, 1.1, -0.7, 1.8, -1.2, 0.8, -1.9, 1.4, -0.9, 1.2];

/** The files of one run. `motion/pii.ts` blacks out the personal data in them. */
function Papers() {
  return (
    <section className="papers" aria-label="The ten files of the run">
      {FILES.map(({ id, name, lines }, i) => (
        <div key={id} className="paper" style={vars({ '--r': `${TURNS[i]}deg` })}>
          <b>{name}</b>
          <pre>
            {lines.map(({ id: line, text }) =>
              text === '…' ? (
                <i key={line}>…{'\n'}</i>
              ) : (
                <span key={line}>
                  {splitPersonal(text).map(({ at, part, kind }) =>
                    kind ? (
                      <Private key={at} kind={kind}>
                        {part}
                      </Private>
                    ) : (
                      part
                    ),
                  )}
                  {'\n'}
                </span>
              ),
            )}
          </pre>
        </div>
      ))}
    </section>
  );
}

interface Part {
  name: string;
  icon?: IconName;
  note?: string;
}

const STORES: Part[] = [
  { name: 'Redis', icon: 'db' },
  { name: 'ClickHouse', icon: 'db' },
  { name: 'Postgres', icon: 'pg' },
  { name: 'Blob storage', icon: 'folder' },
];
const SHIFTS = [4, -6, 5, -3, 6, -4];
const LEANS = [-1.5, 1.1, -0.8, 1.6, -1.2, 0.6];

/** What you have to run, as a stack of boxes. */
function Pile({
  name,
  note,
  parts,
  turn = 0,
  className,
}: {
  name: string;
  note: string;
  parts: Part[];
  /** Leans the boxes in another way. */
  turn?: number;
  className?: string;
}) {
  return (
    <li className={className}>
      <div>
        {parts.map((part, i) => (
          <b
            key={part.name}
            style={vars({
              '--x': `${SHIFTS[(i + turn) % 6]}px`,
              '--r': `${LEANS[(i + turn * 2) % 6]}deg`,
            })}
          >
            {part.icon ? <Icon name={part.icon} size={className ? 22 : 20} /> : null}
            {part.name}
            {part.note ? <small>{part.note}</small> : null}
          </b>
        ))}
      </div>
      <h3>{name}</h3>
      <p>{note}</p>
    </li>
  );
}

/** A bar of a measurement. Each part is a look and a width from 0 to 1. */
function Row({
  label,
  note,
  parts,
  value,
}: {
  label: string;
  note?: string;
  parts: ['on' | 'off' | 'bad', number][];
  value: string;
}) {
  return (
    <div className="bar-row">
      <span className="bar-label">
        {label}
        {note ? <small>{note}</small> : null}
      </span>
      <span className="bar-track">
        {parts.map(([look, width]) => (
          <i key={look} className={look} style={{ width: `${(width * 100).toFixed(2)}%` }} />
        ))}
      </span>
      <span className="bar-value">{value}</span>
    </div>
  );
}

const percent = (time: number) => `${((time / END) * 100).toFixed(3)}%`;

/** The recorded run as a tape that the reader can rewind. */
function Tape() {
  return (
    <div
      className="tape"
      role="slider"
      tabIndex={0}
      aria-label="Time in the run"
      aria-valuemin={0}
      aria-valuemax={END}
      aria-valuenow={END}
      style={vars({ '--x': 100 })}
    >
      <div className="ruler" aria-hidden>
        {[0, 0.5, 1, 1.5, 2, 2.5, 3].map((time) => (
          <span key={time} style={{ left: percent(time * 1000) }}>
            {time.toFixed(1)} s
          </span>
        ))}
      </div>
      <div className="tracks" aria-hidden>
        {STEPS.map(({ row, name, from, to, failed }) => (
          <div
            key={`${row} ${from}`}
            className={failed ? 'b bad' : 'b'}
            data-l={row}
            style={{
              left: percent(from),
              width: `max(4px, ${percent(to - from)})`,
              top: `${row * 34}%`,
              ...vars({ '--p': 100 }),
            }}
          >
            <span>{name}</span>
          </div>
        ))}
      </div>
      <div className="needle" aria-hidden>
        <b>{(END / 1000).toFixed(2)} s</b>
      </div>
    </div>
  );
}

/** What the MCP tool `analyze_trace` answered about this run. */
const ANALYSIS = `analyze_trace
## Errors (1 error runs, 1 root cause)
- ✗ tool get_order  [agent: returns]  1.50s  [8580ad7d]
  path: returns › find_order › get_order
  error: Error: orders API did not answer in 1500 ms

## Latency
critical path: returns (3.10s) › find_order (1.59s) › get_order (1.50s)`.split('\n');

function lookOf(line: string): string {
  if (/✗|error:/.test(line)) return 'bad';
  return /^(##|analyze)/.test(line) ? 'title' : '';
}
