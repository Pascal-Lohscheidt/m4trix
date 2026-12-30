import type { Metadata } from 'next';
import Link from 'next/link';
import { AgentMap } from '@/components/site/AgentMap';
import { Code } from '@/components/site/Code';
import { CopyButton } from '@/components/site/CopyButton';
import { Dock, Icon } from '@/components/site/Icon';
import { vars } from '@/components/site/vars';
import { GITHUB_REPO } from '@/lib/docs/site';
import './home.css';
import { Main } from './Main';
import { Rack } from './Rack';

export const metadata: Metadata = {
  title: { absolute: 'm4trix: agents on more than one server' },
  description:
    'An agent orchestrator for distributed, event-based agent loops in TypeScript. Crash recovery, approvals, chats that reconnect, evals and traces are included.',
  alternates: { canonical: '/' },
};

export default function HomePage() {
  return (
    <Main>
      <header className="home-top">
        <div className="say">
          <h1>
            Too many
            <br />
            agents for
            <br />
            one server?
          </h1>
          <p className="lead">
            <b>m4trix is an agent orchestrator</b> for distributed, event-based agent loops.
            Batteries included: crash recovery, approvals, chats that reconnect, evals and traces.
          </p>
          <Link className="btn" href="/docs/getting-started/hello-world">
            Build your first agent
          </Link>
          <div className="two">
            <CopyButton command="npm install @m4trix/core effect@4" />
            <a className="btn g" href={GITHUB_REPO}>
              <Icon name="github" size={18} />
              Read the code
            </a>
          </div>
          <p className="fine">TypeScript, MIT, alpha</p>
        </div>
        <Rack />
      </header>

      <section className="scale sec">
        <h2>
          Four servers,
          <br />
          <span className="in">four times the runs.</span>
        </h2>
        <p className="lead">
          Each new server brought its own runs, and the answer stayed at 1.3 seconds until Postgres
          was full.
        </p>
        <Stacks />
        <p className="fine">
          At six servers, Postgres with 2 CPUs was full. With 4 CPUs it kept up again. One laptop,
          containers, half a CPU and 50 users per server, one Postgres, and a script in place of the
          model. No run failed. The one-server trials ran side by side: alone, one server gave only
          28, because the laptop slows idle cores.
        </p>
      </section>

      <section className="kill">
        <h2>
          <span>Servers die.</span>
          <span className="in">Runs move on.</span>
        </h2>
        <div className="victim">
          <p>
            <b>Server 1</b>
            <span>step 4 of 5</span>
          </p>
          <div className="row">
            <Dock />
            <Dock />
            <Dock />
            <Dock />
            <Dock />
          </div>
        </div>
        <p className="lead">
          When a server goes quiet, another one takes its runs from the last saved step.
        </p>
        <div className="floor">
          <Dock turn={-22} />
          <Dock turn={9} />
          <Dock turn={38} />
          <Dock turn={-8} />
          <Dock turn={17} />
        </div>
      </section>

      <section className="handover">
        <div className="hold">
          <h2>
            Server 1 started the refund.
            <br />
            <span className="in">Server 2 finished it.</span>
          </h2>
          <ol className="lanes">
            <li className="lab c">Customer</li>
            <li className="msg">Please refund order 1042.</li>
            <li className="lab s1">
              Server 1<em>killed</em>
            </li>
            <li className="st s1" style={vars({ '--c': 2 })}>
              <Dock />
              <p>Model reads the message</p>
            </li>
            <li className="st s1" style={vars({ '--c': 3 })}>
              <Dock />
              <p>
                <span className="mono">find_order 1042</span> delivered, 39 €
              </p>
            </li>
            <li className="st s1" style={vars({ '--c': 4 })}>
              <Dock />
              <p>Model decides: refund it</p>
            </li>
            <li className="st s1 no" style={vars({ '--c': 5 })}>
              <Dock />
              <p>Refund, key 1042. Server dies</p>
            </li>
            <li className="gap">
              <b>0 s</b>
              <span>of silence</span>
            </li>
            <li className="lab s2">Server 2</li>
            <li className="st s2" style={vars({ '--c': 7 })}>
              <Dock />
              <p>Same key. “Already paid.”</p>
            </li>
            <li className="st s2 no" style={vars({ '--c': 8 })}>
              <Dock />
              <p>Model writes the answer</p>
            </li>
            <li className="msg back">Your 39 € are on their way.</li>
          </ol>
          <p className="fine">
            This is what <span className="mono">once()</span> and a key at the payment service give
            you. A script played the model.
          </p>
        </div>
      </section>

      <section className="proof sec">
        <p className="giant">
          We sent <b>2,800 refunds</b> to <b>three servers</b>, 40 new ones a second. Then we{' '}
          <b>killed one</b> with kill -9. It had 18 runs on it. The other two waited the default 30
          seconds, then <b>finished all 18.</b> Meanwhile, their own runs still took 1.3 seconds.
          The payment service got 2,801 requests. <b>One came twice, with the same key,</b> so it
          could be ignored.
        </p>
        <figure className="dots">
          <canvas
            role="img"
            aria-label="2,800 runs. 17 runs of the killed server took about 32 seconds, 20 runs of the deployed server up to 2.8 seconds, all others about 1.3 seconds"
          />
          <div className="tip" />
        </figure>
        <p className="fine">
          Every dot is a run: when it began, and how long it took. Three servers in containers on
          one laptop, one Postgres, a script in place of the model.
        </p>
      </section>

      <section className="chats sec">
        <h2>
          The chat goes on.
          <br />
          <span className="in">The server may not.</span>
        </h2>
        <ul>
          <li>
            <p className="cap">
              Answers now.
              <br />
              Reports back later.
            </p>
            <Chat name="later" />
          </li>
          <li>
            <p className="cap">
              Approved 11 days later,
              <br />
              on server 3.
            </p>
            <Chat name="wait" />
          </li>
          <li>
            <p className="cap">
              Corrected halfway.
              <br />
              No restart.
            </p>
            <Chat name="steer" />
          </li>
          <li>
            <p className="cap">
              Reloaded. Other server.
              <br />
              Same answer.
            </p>
            <Chat name="reload" />
          </li>
        </ul>
      </section>

      <section className="network sec">
        <div className="say">
          <h2>
            Agent <b className="n">51</b>
            <br />
            is one file.
          </h2>
          <p className="lead">
            Each agent listens for the events it needs and sends its own. A new agent is a new file
            and one registration, plus an event if the topic is new.
          </p>
          <pre className="code" />
          <label>
            <span>3</span>
            <input type="range" min="3" max="100" defaultValue="51" aria-label="Number of agents" />
            <span>100 agents</span>
          </label>
          <p className="fine">
            Two generated apps, 3 to 100 agents: 203 changed lines in existing files with m4trix,
            358 with LangGraph (310 with one shared state key).{' '}
            <Link href="/agents#growth">See the code of both</Link>
          </p>
        </div>
        <figure>
          <AgentMap />
        </figure>
      </section>

      <section className="host sec">
        <h2>Your app and one database.</h2>
        <p className="lead">
          m4trix is a library inside your app. Your servers share runs through Postgres, and that is
          all you run.
        </p>
        <ul className="piles">
          <li className="me">
            <div>
              <b style={vars({ '--x': '-3px', '--r': '-1.6deg' })}>
                <Icon name="mark" size={26} />
                Your app
              </b>
              <b style={vars({ '--x': '4px', '--r': '0.5deg' })}>
                <Icon name="pg" size={26} />
                Postgres
              </b>
            </div>
            <h3>m4trix</h3>
          </li>
          <li>
            <div>
              <b style={vars({ '--x': '-7px', '--r': '2.2deg' })}>Your app</b>
              <b style={vars({ '--x': '5px', '--r': '-1.4deg' })}>
                Agent Server<small>licence key</small>
              </b>
              <b style={vars({ '--x': '-2px', '--r': '0.9deg' })}>
                <Icon name="db" size={22} />
                Redis
              </b>
              <b style={vars({ '--x': '3px', '--r': '-0.3deg' })}>
                <Icon name="pg" size={22} />
                Postgres
              </b>
            </div>
            <h3>LangGraph Agent Server</h3>
          </li>
          <li>
            <div>
              <b style={vars({ '--x': '6px', '--r': '-2deg' })}>Your app</b>
              <b style={vars({ '--x': '-5px', '--r': '1.5deg' })}>Your workers</b>
              <b style={vars({ '--x': '4px', '--r': '-0.8deg' })}>Temporal server</b>
              <b style={vars({ '--x': '-1px', '--r': '0.3deg' })}>
                <Icon name="db" size={22} />A database
              </b>
            </div>
            <h3>Temporal</h3>
          </li>
        </ul>
        <p className="fine">
          From the{' '}
          <a href="https://docs.langchain.com/langsmith/deploy-standalone-server">LangGraph</a> and{' '}
          <a href="https://docs.temporal.io/temporal">Temporal</a> docs, December 2026. Both also
          offer managed hosting, and Temporal runs much more than agents.
        </p>
        <div className="window">
          <div className="bar">
            <button type="button">On your servers</button>
            <button type="button">On your laptop</button>
          </div>
          <Code>{`
const db = new Pool({ connectionString: process.env.DATABASE_URL });
const store = createPostgresStore({ query: (text, params) => db.query(text, params) });
await store.setup();

const app = await LoopAgent.network(support, { store, name: 'support' }).start();

export const { GET, POST, DELETE } = chatEndpoint(app, { auth });

process.on('SIGTERM', async () => {
  await app.stop({ drain: '20 seconds' }); // longer runs move to another server
  process.exit(0);
});
`}</Code>
          <Code>{`
const db = new PGlite('./data'); // Postgres as an npm package, the data is a folder
const store = createPostgresStore({ query: (text, params) => db.query(text, params) });
await store.setup();

const app = await LoopAgent.network(support, { store, name: 'support' }).start();

export const { GET, POST, DELETE } = chatEndpoint(app, { auth });
`}</Code>
        </div>
      </section>

      <section className="product sec" style={vars({ '--acc': '#34d399', '--acc-ink': '#03150e' })}>
        <div className="say">
          <h2>
            Averages hide
            <br />
            the bad answer.
          </h2>
          <p className="lead">
            Ask each question 20 times. If one answer is wrong, the question fails, and{' '}
            <span className="mono">--ci</span> exits with code 1.
          </p>
          <div className="btns">
            <Link className="btn" href="/evals">
              Read about Evals
            </Link>
          </div>
        </div>
        <Wall />
      </section>
      <section
        className="product tr sec"
        style={vars({ '--acc': '#a78bfa', '--acc-ink': '#0e0820' })}
      >
        <div className="say">
          <h2>
            Claude Code
            <br />
            reads your traces.
          </h2>
          <p className="lead">
            Tracing is free and runs on your servers, so no tracing company gets your customers'
            data. The viewer is an MCP server: your coding agent can find the step that failed.
          </p>
          <div className="btns">
            <Link className="btn" href="/tracing">
              Read about Tracing
            </Link>
          </div>
        </div>
        <div className="terminal">
          <p className="q">
            <Icon name="model" size={20} />
            Why did we refuse the return of the desk lamp?
          </p>
          <TraceBars />
          <pre className="mono">
            {'analyze_trace\n'}
            <i>✗ tool get_order 1.50s</i>
            {'\n  returns › find_order › get_order\n'}
            <i>{'  orders API did not answer in 1500 ms'}</i>
          </pre>
        </div>
      </section>

      <section className="not-for-you sec">
        <h2>Please don’t use it if</h2>
        <ul>
          <li>
            <b>You run one agent on one server.</b> LangGraph finishes more runs there.{' '}
            <Link href="/agents#load">See the test</Link>
          </li>
          <li>
            <b>You write Python.</b> We only write TypeScript.
          </li>
          <li>
            <b>You want someone to host it for you.</b> We host nothing.
          </li>
          <li>
            <b>You cannot live with an alpha.</b> If you can, pin the version.
          </li>
        </ul>
      </section>

      <section className="end">
        <h2>
          Kill a server
          <br />
          <span className="in">yourself.</span>
        </h2>
        <div className="btns">
          <Link className="btn" href="/docs/getting-started/hello-world">
            Build your first agent
          </Link>
          <a className="btn g" href={GITHUB_REPO}>
            <Icon name="github" size={18} />
            GitHub
          </a>
        </div>
        <p className="fine">
          Starts with PGlite, Postgres as an npm package. Your data is a folder.
        </p>
        <div className="pile" aria-hidden />
      </section>
    </Main>
  );
}

/** Measured, median of three rounds. A block is ten finished runs in each second. */
const SERVERS = [
  { servers: 1, cpus: 2, runsPerSecond: 37.6, answer: 1325, turn: -9 },
  { servers: 2, cpus: 2, runsPerSecond: 73.4, answer: 1335, turn: 6 },
  { servers: 4, cpus: 2, runsPerSecond: 149.3, answer: 1329, turn: -5 },
  { servers: 6, cpus: 2, runsPerSecond: 166.5, answer: 1795, turn: 11, full: true },
  { servers: 6, cpus: 4, runsPerSecond: 220.9, answer: 1346, turn: -7 },
].map((row, k) => ({
  ...row,
  blocks: Array.from({ length: Math.round(row.runsPerSecond / 10) }, (_, i) => ({
    id: i,
    x: (((i * 37 + k * 11) % 9) - 4) * 0.9,
    turn: (((i * 23 + k * 7) % 7) - 3) * 0.16,
  })),
}));

function Stacks() {
  return (
    <ol className="stacks">
      {SERVERS.map(({ servers, cpus, runsPerSecond, answer, turn, full, blocks }) => (
        <li key={`${servers} ${cpus}`} className={full ? 'full' : undefined}>
          <div>
            <Dock turn={turn} />
            <div className="pl">
              {blocks.map((block) => (
                <i
                  key={block.id}
                  style={vars({ '--x': `${block.x}px`, '--r': `${block.turn}deg` })}
                />
              ))}
            </div>
          </div>
          <b>{Math.round(runsPerSecond)}</b>
          <span>
            <u>
              {servers} {servers === 1 ? 'server' : 'servers'}
              {cpus > 2 ? (
                <>
                  , <span className="wide-only">Postgres with 4 CPUs</span>
                  <span className="phone-only">bigger Postgres</span>
                </>
              ) : null}
            </u>
            <span className="wide-only">runs a second, </span>
            {(answer / 1000).toFixed(2)} s
          </span>
        </li>
      ))}
    </ol>
  );
}

/** One of the four phones. `motion/chats.ts` plays the conversation. */
function Chat({ name }: { name: 'later' | 'wait' | 'steer' | 'reload' }) {
  return (
    <div className="ph" data-chat={name}>
      <header>
        Book shop
        <span />
      </header>
    </div>
  );
}

/** 24 questions, each asked 20 times. Four answers are wrong. */
const WRONG = new Set([131, 190, 192, 194]);
const ANSWERS = Array.from({ length: 480 }, (_, id) => ({ id, wrong: WRONG.has(id) }));

function Wall() {
  return (
    <div className="wall" aria-hidden>
      {ANSWERS.map(({ id, wrong }) => (
        <i key={id} className={wrong ? 'bad' : undefined} />
      ))}
    </div>
  );
}

/** Start and end of the first steps of the recorded run on the tracing page, in ms. */
const STEPS = [
  { from: 13, to: 462 },
  { from: 14, to: 454 },
  { from: 464, to: 2050 },
  { from: 467, to: 1970, failed: true },
  { from: 1982, to: 2046 },
  { from: 2052, to: 2171 },
  { from: 2054, to: 2167 },
];

function TraceBars() {
  const percent = (ms: number) => `${((ms / 3100) * 100).toFixed(1)}%`;
  return (
    <div className="trace-bars" aria-hidden>
      {STEPS.map(({ from, to, failed }) => (
        <i
          key={from}
          className={failed ? 'bad' : undefined}
          style={vars({ '--l': percent(from), '--w': percent(to - from) })}
        />
      ))}
    </div>
  );
}
