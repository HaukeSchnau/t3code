# Thread asks

Checks the turn-end detector: whether the text-generation model reads a run's final message as waiting on the user, whether it sees that an open ask of the thread's orchestration already covers it, and whether the ask it writes names what the user must decide, with the offered options and a line of why. The prompt, output schema and sanitizer come from `@t3tools/provider-core` (`buildTurnEndAskPrompt`, `fromRunner`), so the eval runs the server's own path with the Anthropic Messages API in place of the Claude CLI. Structured output stands in for the CLI's `--json-schema`.

## Run

```sh
cd evals
pnpm thread-asks --out runs/asks
pnpm thread-asks --out runs/asks-new --baseline runs/asks/results.jsonl
```

- `ANTHROPIC_API_KEY` in the repo root `.env` pays for the calls.
- Flags: `--model <id>` (default `claude-haiku-5-5`, the cheapest Claude model), `--effort <level>`, `--case <id>` (repeatable), `--samples <n>` (default 3), `--concurrency <n>` (default 6), `--baseline <results.jsonl>`.
- A waiting case passes when the sample raises an ask (waits, and no open ask covers it) whose line is under 120 characters, does not start with "The agent", and matches the case's `ask` pattern; whose options are exactly those the case's `options` patterns match, never a bare yes or no; and whose why is one line under 200 characters that does not talk about the agent. A control passes when the sample raises nothing. A case fails when half or more of its samples fail.
- A run writes `results.jsonl` (one row per sample) and `summary.md` (pass counts, asks with their options, failures, tokens and cost).
- Cost: a full run of 54 cases at 5 samples is about 525k input tokens on Haiku 5.5, under $0.08.

## What counts as waiting

Most turn endings in long autonomous threads are status reports, so each waiting pattern has a control that looks like it.

- A direct question at the end of finished work counts when the agent waits for the answer before doing that next thing ("Want me to rename it in the router too?"). An optional offer phrased as "Tell me if you want...", "Let me know if...", or "Say if you'd rather..." does not.
- A request for the user's action without a question mark counts ("The PR is ready for your review. I'll merge once you approve.").
- A generic sign-off question ("Anything else?", "Does that answer it?") does not.
- A hand-off stated rather than asked ("Whether to send those three is your call.") counts, also next to a relay or a status report in the same message.
- These do not, each from a false ask in the first ten days: a need another agent or thread owes, a question another thread asks the user itself, "At 09:15 I'll ask you", the agent's own next steps, and the user's own question repeated back.
- An ending that waits on a decision an open ask of the thread, its parent, its children or its siblings already asks raises nothing (`openAsks` on a case). When the ending hands the user two decisions and an open ask covers one, the ask is the other one.

## Add a case

Add an entry to `cases.ts` with an `id`, a `source`, `waits`, the user's latest message, the agent's final message, any `openAsks`, and for waiting cases an `ask` pattern naming the subject and, when the message offers choices, one `options` pattern per choice. Use `acme/app`-style names and no user data.
