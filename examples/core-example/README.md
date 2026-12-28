# Core example: a chat with tools (Next.js)

The support chat of a small book shop, built with `LoopAgent` from `@m4trix/core`. It shows the
answer and the reasoning while they are written, the tool calls, and a refund that waits for your
yes or no. You can write while it answers, stop a turn, reload the page, and lose the connection for
a moment. A second window shows the same chat as it goes on.

## Run it

You need Node.js 20 or later and pnpm. In the root of the repository:

```bash
pnpm install
pnpm exec turbo run build --filter=@m4trix/core
pnpm --filter core-example dev
```

Open [http://localhost:3000/sse](http://localhost:3000/sse) and try:

- `Where are 1001 and 1002?` for two tool calls
- `Refund 1002` for a call that needs your approval
- `Tell me a story` for a long answer that you can stop, or reload the page in. What you write
  meanwhile waits until it is over
- The same address in a second window, next to the first one

This needs no API key: without one, a small script (`demo-model.ts`) stands in for the language
model. To talk to a real one, put your key in `examples/core-example/.env.local` and start again:

| Variable         | What it does                                                          |
| ---------------- | --------------------------------------------------------------------- |
| `OPENAI_API_KEY` | Uses a model of OpenAI instead of the script                          |
| `OPENAI_MODEL`   | Which one. Default: `gpt-5.4`                                         |
| `DATABASE_URL`   | Keeps the chats in Postgres. Without it they are gone after a restart |

If OpenAI answers that your organization must be verified to generate reasoning summaries, verify it
or remove the line `reasoningSummary` in `model.ts`. The sidebar then stays empty.

## How it works

The server is in `app/sse/api`:

| File            | What is in it                                                                         |
| --------------- | ------------------------------------------------------------------------------------- |
| `assistant.ts`  | **Start here.** The agent: its model, its prompt and its two tools                    |
| `model.ts`      | The language model, through the AI SDK                                                |
| `demo-model.ts` | The script that is used without a key                                                 |
| `store.ts`      | Where the chats are kept: in memory or in Postgres                                    |
| `route.ts`      | The route `/sse/api`: starts the agent once, and serves its chats with `chatEndpoint` |

On the page, `app/sse/sse-chat.tsx` makes a chat with `createChat` and hands it to
`components/chat`, which shows it. `createChat` loads the messages, sends, follows the answer as a
stream of events (server-sent events), connects again after a lost connection, and goes on in the
middle of an answer after a reload. With `follow: true` it also shows at once what another window
does.

A turn that needs an approval ends; your decision starts the next one. That is why an approval can
wait as long as it has to, even through a restart of the server when the chats are in Postgres. You
can also approve in one window what you asked for in the other.

There is no login. Whoever knows the id of a chat can read it: see the comment in `route.ts` for
where to add one.

## The tRPC page

`/trpc` and `/trpc/api` are placeholders. A tRPC version would reuse `components/chat` and bring an
`AgentChat` of its own (`components/chat/types.ts`).
