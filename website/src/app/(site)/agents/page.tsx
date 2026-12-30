import type { Metadata } from 'next';
import Link from 'next/link';
import { AgentMap } from '@/components/site/AgentMap';
import { Code } from '@/components/site/Code';
import { CopyButton } from '@/components/site/CopyButton';
import { Tile } from '@/components/site/Icon';
import { vars } from '@/components/site/vars';
import './agents.css';
import { CASES } from './load-test';
import { Main } from './Main';
import { SERVERS } from './servers';

export const metadata: Metadata = {
  title: { absolute: 'm4trix Agents: agents that outlive servers' },
  description:
    'Write each agent as a TypeScript file. When a server crashes or you deploy, another one finishes the run. With approvals, chats that reconnect and typed events.',
  alternates: { canonical: '/agents' },
};

export default function AgentsPage() {
  return (
    <Main>
      <header className="top">
        <h1>
          Agents that
          <br />
          <span className="in">outlive servers.</span>
        </h1>
        <div className="say">
          <p className="lead">
            Each agent is a TypeScript file. With a store, any of your servers can finish its runs.
          </p>
          <div className="btns">
            <Link className="btn" href="/docs/getting-started/hello-world">
              Build your first agent
            </Link>
            <CopyButton command="npm install @m4trix/core effect@4" />
          </div>
          <p className="fine">
            This one is a drawing, with a shorter wait.{' '}
            <Link href="#recordings">See the recordings</Link>
          </p>
        </div>
        <section className="yard" aria-label="One run and the servers it was on">
          <p className="cnt" />
          <p className="hint">Go on, click it.</p>
          <button className="server" type="button" aria-label="Kill server 1">
            <b>Server 1</b>
            <span>running</span>
          </button>
          <div className="run" aria-hidden>
            <Tile icon="model" />
            <Tile icon="find" />
            <Tile icon="model" />
            <Tile icon="refund" />
            <Tile icon="answer" />
          </div>
          <p className="bub">Your 39 € are on their way.</p>
        </section>
      </header>

      <section className="sec route">
        <div className="head">
          <h2>
            The whole agent
            <br />
            <span className="in">fits on a screen.</span>
          </h2>
          <p className="lead">
            An AI SDK model, a prompt, your tools, and a route that streams, reconnects and takes
            approvals.
          </p>
        </div>
      </section>
      <section className="whole">
        <div className="panel wcode">
          <Code id="agent-route">{`
const refund = Tool.of({ name: 'refund', description: 'Pays back' })
  .input(S.Struct({ id: S.String }))
  .define(({ input: { id }, once }) =>
    once('refund', () => payments.refund({ order: id, key: id })),
  );

const support = LoopAgent.of('support', {
  model: aiSdkModel({ model: anthropic('claude-opus-5-5'), streamText, jsonSchema }),
  system: 'You are the support agent of a book shop.',
  tools: [findOrder, refund],
});

const db = new PGlite('./data');
const store = createPostgresStore({ query: (text, params) => db.query(text, params) });
await store.setup();

export const { GET, POST, DELETE } = chatEndpoint(
  () => LoopAgent.network(support, { store, name: 'support' }).start(),
  { auth },
);
`}</Code>
        </div>
        <ol className="wlist">
          <li data-from="0" data-to="4">
            <button type="button">
              <b>A tool</b>
              <span>
                Pass the same key on retry so the payment service can recognise a duplicate.
              </span>
            </button>
          </li>
          <li data-from="6" data-to="10">
            <button type="button">
              <b>The agent</b>
              <span>Your AI SDK model, a prompt and the tools.</span>
            </button>
          </li>
          <li data-from="12" data-to="14">
            <button type="button">
              <b>A place to save steps</b>
              <span>
                PGlite is Postgres in a folder, from npm. Later, put your real Postgres here.
              </span>
            </button>
          </li>
          <li data-from="16" data-to="19">
            <button type="button">
              <b>The route</b>
              <span>
                It streams the answer, lets the page reconnect, and takes stop requests and
                approvals.
              </span>
            </button>
          </li>
        </ol>
      </section>
      <p className="fine under-code">
        Imports, authentication and your own functions are left out.
      </p>

      <section id="recordings" className="sec intro">
        <div className="head">
          <h2>
            We broke one refund
            <br />
            <span className="in">five ways.</span>
          </h2>
          <p className="lead">
            A crash, a deploy, a reload, a late approval and a webhook that came twice, recorded
            with real server processes and a script as the model.
          </p>
        </div>
      </section>
      <fieldset className="seg incidents" aria-label="Recorded scenario">
        <button type="button">Crash</button>
        <button type="button">Deploy</button>
        <button type="button">Reload</button>
        <button type="button">Approval</button>
        <button type="button">Duplicate webhook</button>
      </fieldset>
      <section className="runs">
        <ol className="cases">
          <li data-scenario="crash">
            <h3>The server crashes</h3>
            <p>
              We killed server A while it was paying the refund. After 30 seconds of silence, server
              B took the run. It read three steps from the store and ran the refund again. The
              payment service knew the key and paid once.
            </p>
            <Code>{`
once('refund', () => payments.refund({ order: id, key: id }))
`}</Code>
            <p className="num">
              <b>31.3 s</b>
              <span>until the next step began. You can set the 30 seconds.</span>
            </p>
          </li>
          <li data-scenario="deploy">
            <h3>You deploy</h3>
            <p>
              Server A was told to stop during the second model call. It handed the run over, and
              server B asked the model again. With <span className="mono">drain</span>, runs that
              end soon can finish on the old server first.
            </p>
            <Code>{`
await app.stop({ drain: '20 seconds' });
`}</Code>
            <p className="num">
              <b>0.25 s</b>
              <span>until the new server continued.</span>
            </p>
          </li>
          <li data-scenario="reload">
            <h3>The page reloads</h3>
            <p>
              The page was closed for 0.9 seconds, and the run continued. The new page got what was
              stored and then followed the rest. A run without a page continues for 30 seconds, or
              for as long as you set.
            </p>
            <Code>{`
const chat = createChat({ url: '/api/chat?chat=42' });
`}</Code>
            <p className="num">
              <b>0</b>
              <span>model calls were repeated.</span>
            </p>
          </li>
          <li data-scenario="approve">
            <h3>A person has to say yes</h3>
            <p>
              The question ended the run. Then we killed both servers, started a third one, opened
              the chat again and said yes. The refund ran there, with the input that the page had
              shown.
            </p>
            <Code>{`
Tool.of({ name: 'refund', description })
  .needsApproval()
`}</Code>
            <p className="num">
              <b>0</b>
              <span>processes wait for the answer. It can come next week.</span>
            </p>
          </li>
          <li data-scenario="twice">
            <h3>A webhook comes twice</h3>
            <p>
              The second call reached the other server 0.2 seconds after the first. It has the same
              key, so server B gave back the run that was already at work.
            </p>
            <Code>{`
app.start(message, { contextId, idempotencyKey: event.id });
`}</Code>
            <p className="num">
              <b>1</b>
              <span>run for two calls, and one refund.</span>
            </p>
          </li>
        </ol>
        <div className="stage">
          <canvas className="gl" aria-hidden />
          <div className="deck" aria-hidden />
          <div className="slot" aria-hidden />
          <div className="bar">
            <p className="clock">
              <b>0.00</b>
              <span>s</span>
            </p>
            <p className="state" aria-live="polite" />
            <button type="button" className="btn g again">
              Play again
            </button>
          </div>
        </div>
      </section>

      <section className="sec rerun">
        <div className="head">
          <h2>
            What runs twice
            <br />
            <span className="in">after a crash.</span>
          </h2>
          <p className="lead">
            Finished steps come from the store. The step that was cut off runs again, so a payment
            needs <code>once()</code> and a key.
          </p>
        </div>
        <ul className="twice">
          <li>
            <Tile icon="ok" look="on" />
            <b>Any finished step</b>
            <p>Comes from the store.</p>
            <em>Nothing to write</em>
          </li>
          <li>
            <Tile icon="model" look="n" />
            <b>A model call</b>
            <p>
              The model is asked again, and you pay for that call again. The page drops the half
              answer.
            </p>
            <em>Nothing to write</em>
          </li>
          <li>
            <Tile icon="find" look="n" />
            <b>A tool that only reads</b>
            <p>Runs again.</p>
            <em>Nothing to write</em>
          </li>
          <li>
            <Tile icon="refund" look="n" />
            <b>A payment with a key</b>
            <p>Runs again. The payment service knows the key and does nothing.</p>
            <em className="mono">once() and the key</em>
          </li>
          <li>
            <Tile icon="refund" look="x" />
            <b>A payment without one</b>
            <p>
              Does not run again. The model is told that the result is unknown, so it can look or
              ask.
            </p>
            <em className="mono">.rerunAfterCrash(false)</em>
          </li>
        </ul>
      </section>

      <section className="sec types">
        <div className="head">
          <h2>
            Rename a field.
            <br />
            <span className="in">Watch it fail.</span>
          </h2>
          <p className="lead">
            Agents talk through typed events, so TypeScript marks every agent that still reads the
            old name.
          </p>
        </div>
        <div className="ty rise">
          <fieldset className="tyl" aria-label="What goes wrong">
            <button type="button">
              <b>You rename a field</b>
              <span>Every agent that reads the old name gets an error.</span>
            </button>
            <button type="button">
              <b>An agent sends the wrong event</b>
              <span>It can only send the events it declares.</span>
            </button>
          </fieldset>
          <div className="tyr panel">
            <div className="pane">
              <p className="fname">events.ts</p>
              <Code diff>{`
 export const RefundAsked = AgentNetworkEvent.of('refund-asked', S.Struct({
   order: S.String,
-  total: S.Number,
+  amount: S.Number,
 }));
`}</Code>
              <p className="fname">agents/fraud.ts</p>
              <Code>{`
export const fraud = Agent.of('fraud')
  .listensTo([RefundAsked])
  .emits([FraudFound])
  .logic(async ({ triggerEvent, emit }) => {
    const { order, total } = triggerEvent.payload;
//~ total | Property 'total' does not exist on type '{ readonly order: string; readonly amount: number; }'.
    if (await score(total) > 0.8) emit(FraudFound.make({ order }));
  });
`}</Code>
            </div>
            <div className="pane">
              <p className="fname">agents/fraud.ts</p>
              <Code>{`
export const fraud = Agent.of('fraud')
  .listensTo([RefundAsked])
  .emits([FraudFound])
  .logic(async ({ triggerEvent, emit }) => {
    const { order, amount } = triggerEvent.payload;
    if (await score(amount) > 0.8) emit(RefundPaid.make({ order }));
//~ RefundPaid | Argument of type '{ name: "refund-paid"; … }' is not assignable to parameter of type '{ name: "fraud-found"; … }'.
  });
`}</Code>
            </div>
          </div>
        </div>
      </section>

      <section id="growth" className="sec scale">
        <div className="add-agents">
          <div>
            <h2>
              Add agents.
              <br />
              <span className="in">Leave the</span>
              <br />
              <span className="in">rest alone.</span>
            </h2>
            <p className="lead">
              A new agent is a file and one line in the network. The agents you had keep their code.
            </p>
            <div className="registration">
              <p>The line for the newest agent</p>
              <pre className="code" />
            </div>
          </div>
          <div className="network">
            <figure className="map">
              <AgentMap round />
            </figure>
            <div className="ctl">
              <label htmlFor="network-size">
                <b>3</b>
                <span>agents</span>
              </label>
              <input id="network-size" type="range" min="3" max="100" defaultValue="50" />
              <button className="btn g" type="button">
                Play
              </button>
            </div>
          </div>
        </div>
        <div className="grow">
          <div className="growth-charts">
            <figure className="panel changes">
              <h3>Lines changed in existing files</h3>
              <figcaption />
            </figure>
            <figure className="panel curve">
              <figcaption>
                <b>Lines changed in files you already had</b>
                <span>added up since the third agent</span>
              </figcaption>
              <div className="c" />
            </figure>
          </div>
          <div className="cd">
            <div className="cdh">
              <p className="who" aria-live="polite" />
              <div className="seg">
                <button type="button">What this agent changes</button>
                <button type="button">All of the wiring</button>
              </div>
            </div>
            <div className="libraries">
              <figure className="panel">
                <figcaption>
                  <span>
                    <i className="swatch" style={vars({ '--c': 'var(--m4)' })} />
                    m4trix
                  </span>
                  <small />
                </figcaption>
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, also with the keyboard */}
                <div className="changed-files" tabIndex={0} />
              </figure>
              <figure className="panel">
                <figcaption>
                  <span>
                    <i className="swatch" style={vars({ '--c': 'var(--lg)' })} />
                    LangGraph
                  </span>
                  <small />
                </figcaption>
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, also with the keyboard */}
                <div className="changed-files" tabIndex={0} />
              </figure>
            </div>
            <p className="fine">
              Both apps are generated by one script, and both run: we sent the same ten messages,
              and the same agents did the work. With 100 agents, m4trix has more lines in total,
              1,276 to 952, because each file also declares its events. The numbers are about these
              two designs. In the LangGraph app, each result has its own key in the state. With one
              shared key for all, it would be 310 changed lines instead of 358. It passes its nodes
              as one object, because in this app TypeScript 5.9 stops with an error from 49 chained{' '}
              <span className="mono">.addNode()</span> calls on.
            </p>
          </div>
        </div>
      </section>

      <section className="sec">
        <div className="tools">
          <div className="tl">
            <h2>
              152 tools.
              <br />
              The model
              <br />
              sees two.
            </h2>
            <p className="lead rise">
              <span className="mono">toolSearch</span> gives the model two tools instead: one finds
              the others, one runs them.
            </p>
            <Code id="network-tools">{`
const support = LoopAgent.of('support', {
  model,
  tools: [
    toolSearch({
      tools: [
        mcpTools(github),
      ],
    }),
  ],
});
`}</Code>
          </div>
          <figure className="panel tk">
            <figcaption>
              <b>Tokens for tool definitions, in each model call</b>
              <span>Add MCP servers, one after the other</span>
            </figcaption>
            <fieldset className="mcp-servers" aria-label="MCP servers">
              {SERVERS.map(({ server }) => (
                <button key={server} type="button">
                  {server}
                </button>
              ))}
            </fieldset>
            <div className="tokens">
              <p>
                <span>All tools</span>
                <b />
              </p>
              <i style={vars({ '--c': 'var(--lg)' })} />
            </div>
            <div className="tokens">
              <p>
                <span>With toolSearch, 2 tools</span>
                <b />
              </p>
              <i style={vars({ '--c': 'var(--m4)' })} />
            </div>
            <p className="fine">
              Real tool lists of eight MCP servers, counted with the o200k tokenizer. A search adds
              the tools it finds, up to five at about 240 tokens each, and takes one more model
              call.
            </p>
          </figure>
        </div>
      </section>

      <section id="load" className="sec load">
        <div className="head">
          <h2>
            On one server,
            <br />
            <span className="in">it depends.</span>
          </h2>
          <p className="lead">
            With one CPU per app, LangGraph gets more runs out of a single agent and answers first
            at 1,000 users. With agents working in parallel, m4trix answers first at 500 users.
          </p>
        </div>
        <div className="ld rise">
          <fieldset className="seg" aria-label="What runs">
            {CASES.map(({ name }) => (
              <button key={name} type="button">
                {name}
              </button>
            ))}
          </fieldset>
          <div className="ldg">
            <figure className="panel">
              <figcaption>
                <b>Time until the answer</b>
                <span>median, less is better</span>
              </figcaption>
              <div className="c1" />
            </figure>
            <figure className="panel">
              <figcaption>
                <b>Finished runs per second</b>
                <span>more is better</span>
              </figcaption>
              <div className="c2" />
            </figure>
            <figure className="panel">
              <figcaption>
                <b>Memory at the peak</b>
                <span>less is better</span>
              </figcaption>
              <div className="c3" />
            </figure>
          </div>
          <div className="ldt">
            <p className="result" aria-live="polite" />
            <p className="why" />
          </div>
          <p className="fine setup" />
        </div>
      </section>

      <section className="sec others">
        <div className="head">
          <h2>
            Other ways
            <br />
            <span className="in">to survive a crash.</span>
          </h2>
          <p className="lead">
            DBOS, Workflow SDK, Temporal, LangGraph and Mastra, compared on what you run and what
            happens after a crash or a reload.
          </p>
        </div>
        <table className="rise">
          <thead>
            <tr>
              <td />
              <th>What you run</th>
              <th>After a crash</th>
              <th>After a page reload</th>
            </tr>
          </thead>
          <tbody>
            <tr className="me">
              <th>m4trix</th>
              <td data-h="What you run">A library, and a folder or Postgres</td>
              <td data-h="After a crash">Another server continues by itself</td>
              <td data-h="After a page reload">Built in, on any server</td>
            </tr>
            <tr>
              <th>DBOS</th>
              <td data-h="What you run">
                <a href="https://docs.dbos.dev/architecture">A library and Postgres</a>
              </td>
              <td data-h="After a crash">
                <a href="https://docs.dbos.dev/production/workflow-recovery">
                  The same server continues when it is back.
                </a>{' '}
                With Conductor, another one takes over
              </td>
              <td data-h="After a page reload">A stream you can read again from any point</td>
            </tr>
            <tr>
              <th>Workflow SDK</th>
              <td data-h="What you run">
                <a href="https://workflow-sdk.dev/worlds/postgres-production">
                  A library, and Postgres on your own servers
                </a>
              </td>
              <td data-h="After a crash">Another process continues by itself</td>
              <td data-h="After a page reload">
                <a href="https://workflow-sdk.dev/docs/ai/resumable-streams">Built in</a>
              </td>
            </tr>
            <tr>
              <th>Temporal</th>
              <td data-h="What you run">
                <a href="https://docs.temporal.io/temporal">
                  A server, a database and your workers
                </a>
              </td>
              <td data-h="After a crash">Another worker continues by itself</td>
              <td data-h="After a page reload">
                <a href="https://docs.temporal.io/workflow-streams">
                  A stream with offsets, in preview.
                </a>{' '}
                You build the endpoint
              </td>
            </tr>
            <tr>
              <th>LangGraph.js</th>
              <td data-h="What you run">
                A library and a database, or{' '}
                <a href="https://docs.langchain.com/langsmith/deploy-standalone-server">
                  Agent Server with Postgres, Redis and a licence key
                </a>
              </td>
              <td data-h="After a crash">
                With the library, you invoke the graph again. Agent Server continues by itself
              </td>
              <td data-h="After a page reload">
                <a href="https://docs.langchain.com/oss/javascript/langchain/frontend/join-rejoin">
                  With Agent Server
                </a>
              </td>
            </tr>
            <tr>
              <th>Mastra</th>
              <td data-h="What you run">
                <a href="https://mastra.ai/docs/harness/durable-agents">A library and storage</a>,
                and for several processes a shared PubSub and cache, such as Redis
              </td>
              <td data-h="After a crash">Off by default, in beta. You can switch it on</td>
              <td data-h="After a page reload">Built in, within one process</td>
            </tr>
          </tbody>
        </table>
        <p className="fine">
          From their docs, December 2026. All of them can wait for a person. DBOS, Workflow SDK and
          Temporal make any kind of job durable, and m4trix only agents. Several of them also have a
          cloud that runs this for you.
        </p>
      </section>

      <section className="sec">
        <div className="qa">
          <h2>Questions</h2>
          <div>
            <details>
              <summary>Can a customer be charged twice?</summary>
              <p>
                Only if your payment service does not know the second request is the same. m4trix
                never repeats a payment whose result is stored. When the process dies before that,
                the step runs again with the key you gave it. Give each refund one ID and send it
                with every try. If an order can have two refunds, the order number alone is not
                enough.
              </p>
            </details>
            <details>
              <summary>Why does it take 30 seconds after a crash?</summary>
              <p>
                A server says every 2 seconds that it is alive. After 30 seconds of silence the
                others take it for dead. With a shorter <span className="mono">lease</span> they
                take over sooner, but a server that only stood still for a moment loses its runs. A
                deploy does not wait, because the old server says that it stops.
              </p>
            </details>
            <details>
              <summary>Do I need a database server?</summary>
              <p>
                Not to begin. PGlite is Postgres as an npm package, and its data is a folder. We
                killed the agent in each of its five steps with only that folder, and it finished
                every time. One process uses the folder at a time, so for several servers you need
                Postgres.
              </p>
            </details>
            <details>
              <summary>I use the AI SDK. Do I have to give it up?</summary>
              <p>
                No. m4trix takes AI SDK models as they are. It adds the stored loop around the
                model, the chat route, approvals and limits.
              </p>
            </details>
            <details>
              <summary>Can I keep my LangGraph graph?</summary>
              <p>
                Yes. You can call a compiled graph inside a m4trix agent. The graph then counts as
                one step, unless it has a checkpointer of its own.
              </p>
            </details>
            <details>
              <summary>Will it run on my host?</summary>
              <p>
                Yes, if it gives you a web <span className="mono">Request</span> and{' '}
                <span className="mono">Response</span>: Next.js, Hono, Bun, Deno or Cloudflare
                Workers. Express has its own endpoint. A chat works best in a process that stays up.
                On Cloudflare, a chat needs a Durable Object.
              </p>
            </details>
            <details>
              <summary>Do I need to know Effect?</summary>
              <p>
                No. You describe data with <span className="mono">S</span> from{' '}
                <span className="mono">@m4trix/core</span>. It is the schema part of Effect 4, so
                you install <span className="mono">effect@4</span> next to it. Agents and tools are
                plain async functions.
              </p>
            </details>
            <details>
              <summary>Is it ready for production?</summary>
              <p>
                It is in alpha, and a minor release may break your code. Pin the minor version and
                read the changelog before you update: it marks every breaking change.
              </p>
            </details>
            <details>
              <summary>How real are the five runs?</summary>
              <p>
                They are recordings of the library: two server processes, a chat client, one
                Postgres and a real <span className="mono">kill -9</span>. The model and the payment
                service are scripts, and each step takes 0.7 seconds. We play only the 30 seconds of
                silence faster.
              </p>
            </details>
          </div>
        </div>
      </section>

      <section className="end">
        <h2>
          Write one agent
          <br />
          <span className="in">today.</span>
        </h2>
        <div className="btns">
          <Link className="btn" href="/docs/getting-started/hello-world">
            Build your first agent
          </Link>
          <CopyButton command="npm install @m4trix/core effect@4" />
        </div>
        <div className="pile" aria-hidden />
      </section>
    </Main>
  );
}
