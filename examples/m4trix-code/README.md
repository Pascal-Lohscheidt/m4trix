# m4trix-code

A small terminal coding agent. It reads and searches your project, edits files and runs commands, and asks before it changes anything. The agent is a `LoopAgent` of `@m4trix/core`; what is here is what makes it a program: the tools, the terminal, the sessions on disk and the model. Take it as a start for your own. It runs on macOS and Linux.

```bash
cp .env.example .env                    # in this directory; fill in OPENAI_API_KEY
pnpm --filter m4trix-code start         # works in the directory you are in
pnpm --filter m4trix-code start -- -p "fix the typo in README.md" --yes --cwd ../some-repo
pnpm --filter m4trix-code start -- --session ~/.m4trix-code/my-repo   # goes on where it left off
```

| Option | |
| --- | --- |
| `-p`, `--print <prompt>` | Answers one prompt and leaves. The exit code is 1 when there is no answer |
| `-y`, `--yes` | Allows every change and command without asking |
| `--cwd <dir>` | The workspace. Default: the directory you are in |
| `--session <dir>` | Keeps the conversation in this directory, see [Sessions](#sessions) |
| `--model <id>` | Default `gpt-5.4`, or `M4TRIX_CODE_MODEL` |
| `--max-steps <n>` | How many times the model may be called in a turn. In the last one it has to answer. Default 60 |
| `--context-budget <tokens>` | How long a request may get, see [Long conversations](#long-conversations). Default 100000 |
| `--trace` | Prints what the network does |

In the conversation: `/clear` starts a new one, `/help`, `/exit`. When there is no terminal, the lines come from the input: `printf 'Fix the typo\ny\n' | …`.

## Where things are

| File in `src/` | |
| --- | --- |
| `agent.ts` | The agent: its prompt, its tools, its limits, a hook that refuses edits that cannot work, and the sub-agent `explore` |
| `tools.ts` | `read_file`, `list_files`, `grep`, `write_file`, `edit_file`, `bash`, all in the `Workspace` |
| `model.ts` | The model: OpenAI's Chat Completions API over `fetch` |
| `program.ts` | Starts the network and takes turns: a message, the events of its run, the decisions |
| `screen.ts`, `prompt.ts` | What the terminal shows, and what it asks |
| `session.ts`, `file-store.ts` | A conversation on disk |
| `cli.ts`, `args.ts` | The command line |

A `CLAUDE.md`, `AGENTS.md` or `.claude/CLAUDE.md` in the workspace goes into the prompt.

**Another model.** `OPENAI_BASE_URL` points to any server that speaks the same API, also without a key. For a different API, write another `ChatModel` in place of `model.ts` ([guide](https://m4trix.dev/docs/guides/models)). Errors with `status` and `headers` are enough for core to know when to ask again. The terminal says so when it does.

## A turn

```
your message ─▶ run ─▶ the model answers ─▶ done
                 └───▶ calls wait for a yes ─▶ you decide ─▶ next run ─▶ …
```

- **Permissions.** `write_file`, `edit_file` and `bash` are marked with `.needsApproval()`. The run ends when a call waits, and each decision (`ApprovalDecided`) goes on in a run of its own. At the question, `y` allows the call and Enter refuses it. Anything else refuses it too, and the model gets it as the reason. With `--yes`, the terminal gives the same decision by itself.
- **Searches.** For a question that takes many of them, the model has `explore`: a [sub-agent](https://m4trix.dev/docs/guides/loop-agent#sub-agents) that can read and search, but change nothing. The terminal shows its steps; only its answer gets into the conversation.
- **A question left open** stays in the conversation. A session that was closed there asks again when it is opened. When you write a new message instead, the call is refused.
- **The workspace** keeps the file tools inside its directory, also when a link leads out of it. `list_files` and `grep` use git, but run no program that the `.git/config` of the directory names. A command can do whatever you can, so read it before you allow it.
- **Ctrl+C** cancels the turn, with every process its command started. Without a turn it leaves, and so does a second one when the turn does not end.
- **After a turn that was cancelled or failed**, the terminal says what the model will know in the next one: half an answer is kept when you stopped it and gone when the turn failed, and a call that was running may have taken effect. Both come from core (`applyChatEvent` here, `modelMessages` for the model), so they agree.

## Long conversations

When a request gets longer than `--context-budget`, core shortens old tool outputs, then replaces the older half of the conversation with a summary ([guide](https://m4trix.dev/docs/guides/loop-agent#long-chats)). The terminal says when there is one. The session keeps every event, and the summary too, so a restart goes on with the same context. To watch it, take a small budget such as `--context-budget 6000` and let it read some files.

## Sessions

Without `--session`, a conversation ends with the process. A session directory holds two files:

- `session.json`: the `contextId` of the current conversation. `/clear` puts a new one there, and the old conversation stays in the store.
- `events.jsonl`: the network's store (`file-store.ts`), one JSON line per event, only ever appended. It passes core's `runStoreContract`.

What to know about the store before you take it along:

- It loads the file once and reads from memory. One process per session: two would not see each other's events.
- An event counts once its line is written and `fdatasync`ed, so a crash loses nothing that was acknowledged. A power loss may cost the last events.
- A torn last line, from a process that died while it wrote, is dropped when the file is opened. A broken line anywhere else fails the opening, with its number. After a failed write the store takes no more events; a restart repairs it.
- To forget a session, delete its directory.

Sessions from before this example was built on `LoopAgent` hold other events. Opening one fails with a message and changes nothing; start a new session in another directory.

## Tests

```bash
pnpm exec vitest run examples/m4trix-code   # from the root of the repository
```

`program.spec.ts` runs the whole program with a `scriptedModel` and a terminal made of two streams: approvals, Ctrl+C, a restart in the middle of a conversation, a summary, a search by the sub-agent. The other specs cover one file each: the model against a local server, the tools in a real directory, the store with core's contract.
