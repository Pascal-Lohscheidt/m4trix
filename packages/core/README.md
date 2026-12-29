[![CircleCI](https://dl.circleci.com/status-badge/img/gh/Pascal-Lohscheidt/m4trix/tree/main.svg?style=svg)](https://dl.circleci.com/status-badge/redirect/gh/Pascal-Lohscheidt/m4trix/tree/main)
[![npm version](https://img.shields.io/npm/v/@m4trix%2Fcore)](https://www.npmjs.com/package/@m4trix/core)
[![npm downloads](https://img.shields.io/npm/dm/@m4trix%2Fcore)](https://www.npmjs.com/package/@m4trix/core)
[![license](https://img.shields.io/npm/l/@m4trix%2Fcore)](https://www.npmjs.com/package/@m4trix/core)

# @m4trix/core

A TypeScript library for AI agents: a chat with tools in a few lines, or a network of agents that talk through typed events.

```bash
npm install @m4trix/core effect@4
```

There are two ways in. Both programs below are complete: save one as an `.mts` file and run it with `npx tsx`.

### A chat with tools

You bring a model and some functions. `LoopAgent` calls the model, runs the tools it asks for, and answers.

```bash
npm install ai @ai-sdk/anthropic
```

```ts
import { anthropic } from '@ai-sdk/anthropic';
import { AssistantMessage, aiSdkModel, LoopAgent, S, Tool, UserMessage } from '@m4trix/core';
import { jsonSchema, streamText } from 'ai';

// A tool: what it takes, what it returns, and what it does.
const findOrder = Tool.of({ name: 'find_order', description: 'Looks up an order by its number' })
  .input(S.Struct({ id: S.String }))
  .output(S.Struct({ status: S.String }))
  .define(async ({ input }) => ({ status: input.id === '1042' ? 'shipped' : 'not found' }));

// The agent: it calls the model and the tools until it has an answer.
const support = LoopAgent.of('support', {
  model: aiSdkModel({ model: anthropic('claude-opus-5-5'), streamText, jsonSchema }),
  system: 'You are the support agent of a book shop.',
  tools: [findOrder],
});

const app = await LoopAgent.network(support).start();
const { text } = await app.run(UserMessage.make({ text: 'Where is my order 1042?' }), {
  until: AssistantMessage,
});
console.log(text);
await app.stop();
```

It needs `ANTHROPIC_API_KEY`. Every model of the [AI SDK](https://ai-sdk.dev) works, and [without a key](https://m4trix.dev/docs/getting-started/hello-world#without-an-api-key) a scripted one does.

### A network of your own agents

You write what each agent does and which events it reacts to. m4trix delivers the events and ends the run. No key needed:

```ts
import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

// Events: the messages of your network, each with a schema.
export const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

// An agent: which events it gets, which it may emit, and what it does.
const answerer = Agent.of('answerer')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: `You asked: ${triggerEvent.payload.text}` }));
  });

// The network: who listens where, and where their events go.
const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
  registerAgent(answerer).subscribe(mainChannel).publishTo(mainChannel);
});

const app = await network.start();
const { text } = await app.run(Question.make({ text: 'Hi' }), { until: Answer });
console.log(text);
await app.stop();
// You asked: Hi
```

A `LoopAgent` is an agent in such a network, so you can put others next to it later.

### Behind a route

A route handler from `Request` to `Response`, as in Next.js, Hono, Bun, Deno and Cloudflare Workers. (For Express there is `ExpressEndpoint`.)

```ts
import { anthropic } from '@ai-sdk/anthropic';
import { aiSdkModel, chatEndpoint, LoopAgent } from '@m4trix/core';
import { jsonSchema, streamText } from 'ai';

const support = LoopAgent.of('support', {
  model: aiSdkModel({ model: anthropic('claude-opus-5-5'), streamText, jsonSchema }),
  system: 'You are the support agent of a book shop.',
});

export const { GET, POST, DELETE } = chatEndpoint(() => LoopAgent.network(support).start());
```

That is the server of a whole chat: it loads, streams, goes on after a lost connection, and stops. On the page, `createChat` is the other side of it. Add `auth` before anyone else can reach it: [Stream it to a browser](https://m4trix.dev/docs/guides/loop-agent#stream-it-to-a-browser).

## What is in it

- **Agent networks.** Agents subscribe to channels and publish to channels. Each agent gets the events of a run in order, one at a time; different runs go on side by side.
- **Types from schemas.** Events, tools and answers have a schema (`S`, from [Effect](https://effect.website/)) and are checked while running. The wiring is checked at setup.
- **Tools** with checked input and output, timeouts, retries and approvals, for `LoopAgent` or for the SDKs of OpenAI, Anthropic and the AI SDK. Also from MCP servers and skills.
- **Models.** `completeModel()` calls one, with retries and a second one to fall back on.
- **Conversations.** `ContextFold` turns the events of a conversation into typed state. Views fit it into a model's window, and summaries replace the old part without losing events. `LoopAgent` does that by itself.
- **Streaming.** A client that lost its connection goes on where it was (`Last-Event-ID`). Token deltas are streamed and never stored.
- **On a server.** History per user, in memory or in Postgres; limits on time, events, tokens and cost; a tracer hook ([`@m4trix/tracing`](https://www.npmjs.com/package/@m4trix/tracing)), metrics and a logger.

## What it needs

- **Node.js 20** or newer. A CommonJS project (`require`) needs 20.19 or 22.12. Core uses nothing of Node itself, so it also runs on Vercel Edge, Cloudflare Workers, Deno and Bun.
- **TypeScript 5.7** or newer, with `"strict": true` and `"moduleResolution": "bundler"` (or `"nodenext"`, `"node16"`) in `tsconfig.json`. The old `"node"` cannot find the types of Effect 4, and with `skipLibCheck` it does not say so: the payloads of your events are `any`.
- **`effect` 4.2.2** or newer, the only peer dependency: your code and m4trix share one copy. You need not know it to use m4trix.

| Import | What |
| --- | --- |
| `@m4trix/core` | Everything you build with |
| `@m4trix/core/chat` | What a page needs to show a chat (`createChat`) or follow a run (`followRun`), without server code |
| `@m4trix/core/testing` | `scriptedModel`, and checks for your own store or transport (`runStoreContract`, `runTransportContract`) |

## Documentation

- [Getting started](https://m4trix.dev/docs/getting-started/install): install, first answer, how to …
- [Concepts](https://m4trix.dev/docs/concepts/events): events, channels, agents, networks, [context](https://m4trix.dev/docs/concepts/context), streaming
- [Guides](https://m4trix.dev/docs/guides/loop-agent): loop agent, models, tool sources, Next.js, Express, auth, testing, deployment
- [API reference](https://m4trix.dev/docs/api-reference/agent-network)
- [Migration from 0.18](https://m4trix.dev/docs/project/changelog-migrations) and the [changelog](./CHANGELOG.md)

m4trix is in alpha: the API still changes between releases.

## Contributing

The package lives in the [m4trix monorepo](https://github.com/Pascal-Lohscheidt/m4trix) (pnpm workspace) under `packages/core`.

```bash
pnpm --filter @m4trix/core build        # tsup: ESM, CJS and types
pnpm --filter @m4trix/core typecheck    # sources and specs
pnpm exec vitest run packages/core      # tests
```

Commits follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat(core): ...`, `fix(core): ...`); the changelog is generated from them.

### API report

The public API is recorded in [`api/`](./api) (`core.api.md`, `core-chat.api.md`, `core-testing.api.md`), generated by [API Extractor](https://api-extractor.com/) from the built type declarations. CI runs `api:check`, which fails when an export or a signature changed without the report changing with it.

When you change the public API on purpose:

```bash
pnpm --filter @m4trix/core build
pnpm --filter @m4trix/core api:update   # rewrites api/*.api.md
```

Review the diff of `api/*.api.md` and commit it with your change; a breaking change also needs a changelog entry with migration notes. New exports go into `src/matrix/index.ts` and `src/index.ts` by name (there are no `export *`): keep internal helpers out of them.

CI also runs `pnpm --filter @m4trix/core check:runtime`, which fails when the built bundle imports a Node built-in (core must keep running on Edge runtimes).

## License

MIT

---

Created by the makers of [Stepsailor](https://stepsailor.com) (Pascal Lohscheidt)
