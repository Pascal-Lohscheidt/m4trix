# Assistant app: an assistant in the terminal

A chat in the terminal, built from the parts of `@m4trix/core`: you define the events and the
agents, and bring your own agent loop, here the one of LangChain. The assistant searches the web,
reads and writes files, remembers things, asks before it runs a shell command, and hands bigger
tasks to sub-agents, several at once if it likes.

For a chat in the browser with the ready-made `LoopAgent`, see [`core-example`](../core-example).

## Run it

You need Node.js 20 or later, pnpm and a key for the OpenAI API. In the root of the repository:

```bash
pnpm install
pnpm exec turbo run build --filter=@m4trix/core --filter=@m4trix/tracing
cp examples/assistant-app/.example.env examples/assistant-app/.env   # then put your keys in it
pnpm --filter assistant-app dev
```

| Variable         | What it does                                        |
| ---------------- | --------------------------------------------------- |
| `OPENAI_API_KEY` | Needed                                              |
| `OPENAI_MODEL`   | Which model of OpenAI. Default: `gpt-5.4`           |
| `TAVILY_API_KEY` | Needed to search the web, with <https://tavily.com> |

Try `Run ls -la`, or `Let a sub-agent write a poem into poem.txt`. What a sub-agent does is shown
with its name in front: `sub-agent › writeTextFile`. `/new` starts a new conversation,
`/exit` quits. `Ctrl+C` stops the answer that is being written, and quits at the prompt.

Everything the assistant does happens in the directory `agent-tmp` of this example: its files, its
memory and its commands. Only a command that you approve can reach beyond it.

With `dev --port 4400` the server listens on another port than 4320, and `dev --with-logs` shows
what happens in the network. `pnpm --filter assistant-app build` and then `start` run the bundled
version.

## How it works

The CLI starts a server as a process of its own and talks to it over tRPC:

```
src/cli.ts ── starts ──> src/server-entry.ts
src/cli-chat.ts ── chat.send ──> src/server/router.ts ──> app.start(Prompt)
                <── events ────                       <── run.events([...], { children: true })
                ── chat.resolveCommandApproval ──>        app.reply(request.meta, …)
```

| File                             | What is in it                                                      |
| -------------------------------- | ------------------------------------------------------------------ |
| `src/network/events.ts`          | **Start here.** Everything the agents say to each other and to you |
| `src/network/assistant-agent.ts` | The assistant                                                      |
| `src/network/sub-agent.ts`       | The sub-agent                                                      |
| `src/network/network.ts`         | Puts the agents together. `startAssistant` starts them             |
| `src/network/tools/`             | The tools                                                          |
| `src/network/dependency-layers/` | What the tools need: files, memory, web search                     |
| `src/network/langchain/`         | The loop of LangChain, and the tools as LangChain tools            |
| `src/server/router.ts`           | The API of the server                                              |
| `src/cli-chat.ts`                | What you see in the terminal                                       |

- **One app per process.** `startAssistant` calls `network.start()` once, and every message is a run
  of that app. `chat.send` yields the events of its run, which arrive typed in the CLI. When the
  CLI goes away, or you press `Ctrl+C`, the `signal` of the request stops the run with everything
  in it: the model, the sub-agent and the command.
- **Approvals.** The tool `runCommand` asks with
  `await ask(CommandApprovalRequested.make(…), CommandApprovalResolved)` and waits. The request
  reaches the CLI like every other event, and the CLI sends your answer back with the `meta` of the
  request, so that `app.reply` finds the call that waits for it.
- **The sub-agents.** `spawnSubAgent` begins a run of its own for each task:
  `await run(SubAgentTaskRequested.make(…), { until: SubAgentTaskCompleted, maxDuration: '1 minute' })`.
  A sub-agent knows only its task, not your conversation, and the conversation holds only what it
  answered. When it fails or takes longer than a minute, the tool call fails, the assistant reads
  why, and the turn goes on. `children: true` is what brings the events of these runs to the CLI,
  which knows them by their `meta.parentRunId`.
- **What was said** is not kept in a list: the fold `Conversation` puts it together from the stored
  events. The store is in memory, so conversations are gone when you quit.

tRPC streams the result of a mutation (`httpBatchStreamLink`), so there are no subscriptions here.

## Traces

Every turn is written to `tmp/assistant-app-traces`: the agents, the calls of the model and the
tools. To look at them, in the root of the repository:

```bash
pnpm exec turbo run build --filter=@m4trix/trace-viewer
node packages/trace-viewer/dist/cli.js --path examples/assistant-app/tmp/assistant-app-traces
```
