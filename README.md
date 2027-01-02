# Pi Cache Guard

Asks before a large request on an expensive model misses the prompt cache in
[Pi](https://pi.dev). Coming back to a 150k-token conversation after the cache
has expired re-bills the whole context at the full input price; the guard stops
the prompt first and lets you compact the conversation, send it anyway, switch
to a cheaper model, or cancel. When a request on a guarded model misses the cache anyway, a transcript
notice says why.

[GitHub](https://github.com/kvidzibo/pi-cache-guard)

```text
Cache guard: this request is likely to miss the prompt cache
anthropic/claude-fable-5-2 · 143k tokens of context · idle for 12m, cache lifetime 5m

→ Compact and send
  Send anyway
  Switch to anthropic/claude-opus-5-5 and send
  Switch to anthropic/claude-sonnet-5-6 and send
  Cancel
```

## Install

Requires Pi 1.8.0 or newer and Node 22.19 or newer.

```sh
pi install git:github.com/kvidzibo/pi-cache-guard
```

Restart Pi, or run `/reload` in an existing session. Nothing is guarded until
you choose models in `/pi-cache-guard`.

## Configure

Run `/pi-cache-guard` (TUI only):

| Setting | Default | Meaning |
| --- | --- | --- |
| Guard | on | Turns the confirmation, the footer indicator and the miss notice on or off. |
| Guarded models | none | Models to ask about and to explain misses for, picked from the models available to you. Other models are never interrupted. |
| Context threshold | 100k tokens | Ask only when the context is at least this large. Accepts `100000`, `100k`, `1.5m`. |
| Fallback models | none | Each adds "Switch to … and send" to the confirmation, in the order you picked them. |
| Debug cache misses | off | Save fingerprints or full request pairs on a miss, independently of Guard. Full requires confirmation in the menu. |
| Debug models | guarded | Limit debugging to guarded models or select all models, without adding confirmation prompts for them. |
| Saved captures | | Count and size on disk. Select the row to see the directory. |
| Cache lifetime | auto | Idle time after which the cache counts as lost: `auto`, 5 minutes or 1 hour. |

`auto` uses the lifetime Pi knows for the model (its
[`promptCache`](https://docs.pi.dev/latest/models) entry and
`PI_CACHE_RETENTION`), and 5 minutes when Pi knows none. Set it by hand for a
proxy or custom provider that Pi has no lifetime for.

Settings are saved for all sessions in `pi-cache-guard.json` in the Pi agent
folder (`~/.pi/agent/` by default) and apply to the next prompt without
`/reload`:

```json
{
  "enabled": true,
  "models": ["anthropic/claude-fable-5-2"],
  "thresholdTokens": 100000,
  "fallback": ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-6"],
  "cacheLifetimeSeconds": 3600
}
```

`cacheLifetimeSeconds` accepts any positive number of seconds; leave it out for
`auto`.

## When it asks

Only when all of these hold for a prompt you send while Pi is idle, or for a
message from another extension that starts a run, such as an alert or a
finished background job:

- the guard is on and the current model is guarded;
- the context is at or above the threshold;
- a cache miss is predicted, because since the last completed response on the
  current branch
  - more time passed than the cache lifetime, counting Pi's own
    [cache warming](https://docs.pi.dev/latest/settings) as use,
  - the model changed,
  - earlier context was edited, or
  - there is no completed response at all;
- or, on [pi-claude-bridge](https://www.npmjs.com/package/pi-claude-bridge)
  only, because
  - the thinking level changed; changing it back avoids the question,
  - the last run was cut off during a tool call, for example by a reboot, or
  - a system prompt section changed, such as rules edited before a reload.

"Compact and send" runs Pi's compaction, as `/compact` does, then sends the
prompt with its images. Once the cache is lost this is usually cheaper than
resending everything, but the summary drops detail. It is offered only when
there is history older than the recent part Pi keeps. If compaction fails or
you cancel it, the prompt and any queued meanwhile go back to the editor
unsent.

"Switch to … and send" changes the session model, exactly like `/model`, and
sends the prompt. A fallback model starts with a cache miss of its own, at
its own price. "Cancel" and Escape put the prompt back in the editor; attached
images are not restored.

When another extension started the run, the confirmation says so, with the type
of its message if it has one, and the run waits for your answer. "Cancel" and Escape then stop the run before its first
request, shown as an error in the transcript. The message and any that arrived meanwhile stay in the transcript, so you
can continue from them later. A running compaction is not affected.

"Compact and send" works differently once a run has started. The guard fails its
first request with an error that reads like a context overflow, so that Pi
compacts and sends the same messages itself. Pi therefore calls it a context
overflow; a notice gives the real reason. If compaction fails or you cancel it,
nothing is sent and the messages stay in the transcript. The message that started
the run and any sent along with it are never summarized, however large they are.
The choice is missing when Pi would not recover this way: automatic compaction is
off, a compaction is already running, the last recovery failed and no message of
yours or response followed, or a virtual model is selected.

An extension that already weighed a cache miss can start its run without a
question, by saying so in the details of the message:

```ts
pi.sendMessage(
  { customType: "my-extension", content, display: true, details: { cacheMissDecided: true } },
  { triggerTurn: true },
);
```

This counts for that run only, also for changed prompt sections, and is logged.

Pi finds changed prompt sections only once a run has started, so that question
works the same way for your own prompts: "Cancel" keeps the prompt in the
transcript instead of the editor.

Questions appear one at a time. If another extension starts a run while you
answer for your own prompt, "Send anyway" covers both and queues the prompt into
that run. The other choices cannot be applied then: the prompt goes back to the
editor, and the run gets its own question.

## Before you type

While Pi is idle, the footer shows `⚠ cache gone` when the next prompt would be
asked about: the current model is guarded, the context is at or above the
threshold, and a miss is predicted. It goes away within a second or so once the
cache is in use again, or when you compact or switch to an unguarded model.
A changed system prompt section is not shown here: Pi compares those only when a
run starts.

## After a miss

When a response from a guarded model rewrote 20,000 or more prompt tokens and
read less than half of the previous prompt from the cache, a notice in the
transcript names what changed since the previous response:

```text
Cache miss: 21,715 tokens rewritten ($0.22), 9,983 read
  prompt section changed: rules
  - - Ask before editing files.
  + - Edit files without asking.
  tools changed: +edit, +write, -plan
```

- Causes: changed, added, removed or reordered system prompt sections, with
  the first changed line; added (`+`), removed (`-`) or redefined (`~`) tools;
  compaction; edits to earlier context; a model change; idle time beyond the
  cache lifetime, counting Pi's cache warming as use; on pi-claude-bridge also
  a changed thinking level and a run cut off during a tool call.
- `unknown` means the session recorded none of these.
- No notice on a provider that reports no cache usage to Pi: there is no miss
  to measure.
- [pi-claude-bridge](https://www.npmjs.com/package/pi-claude-bridge) keeps the
  prompt and tools of a running query until the agent stops, so a change made
  mid-run misses the cache on the next query. Such a change is marked
  `applied late by the bridge`.

The notice is read from the session log, costs no model call and is never sent
to the model. It lists what changed, not what the provider's cache keyed on: a
listed change may be harmless on a provider that caches around it.

## Debugging a miss

In `/pi-cache-guard`, set **Debug models** to **all** to investigate Codex
without guarding it. Choose **fingerprints** first, or **full** if you need
to inspect the exact payloads. The JSON settings are `debugModels`
(`guarded` or `all`) and `debug` (`off`, `fingerprints` or `full`).

Debugging compares consecutive requests seen in the running session. The
first request establishes a baseline. A capture is saved only when more
than 1,024 tokens of the smaller prompt were not read from cache and the
session has reported cache activity. This is independent of the 20k notice
threshold. No extra model calls are made.

Look in `~/.pi/agent/cache-misses/` (under the active Pi agent directory).
Each capture has a timestamped directory with `diagnostics.json`: session,
timing, models, token counts, changed fields and keyed fingerprints.
`firstChangedItem` is the zero-based index of the first changed or removed
input item. A null value means no earlier item changed; appending new items
is normal. Providers without an input, messages or contents array get a
field comparison only. Fingerprints use an in-memory key, not plain hashes.

**Full mode stores sensitive data.** It also saves `previous.json.gz` and
`current.json.gz`, containing the prepared request bodies, including any
secrets, source code and screenshots in them. Transport headers are not
collected. The extension keeps the baseline in memory and writes private
files only on misses. **Captures never expire or rotate.** Turning debugging
off stops collection but does not remove files. Delete captures manually.

These are Pi's `before_provider_request` payloads, not wire traces. Later
extensions or the transport can still change them (e.g. Codex WebSocket
continuation). Identical prefixes do not prove provider eviction. Providers
that do not expose this hook cannot be captured.

## Log

`~/.local/state/pi-cache-guard/guard-YYYY-MM.jsonl` (or under `XDG_STATE_HOME`)
says why the guard did or did not ask, one JSON object per line: each decision on a
guarded model with its inputs, your answer and its result, cache misses,
settings changes and failures with their cause. Prompt text is never logged:
errors that could quote it are reduced to their type, code and HTTP status,
and causes of a miss to their first line. The
last three monthly files are kept.

```json
{"time":"2026-01-05T10:00:00.000Z","session":"…","event":"not asked","reason":"below threshold","model":"anthropic/claude-fable-5-2","tokens":42154,"threshold":100000,"lifetimeSeconds":300}
```

Not logged: prompts on other models, and those the guard never checks (see
below).

## Limitations

- It is a prediction from session history. The provider reports the real cache
  result only in the response, so expect occasional false alarms and misses
  that were not announced.
- Not predicted: changes to the tool set; on providers other than
  pi-claude-bridge, changes to the system prompt or the thinking level; a
  provider answering with a different model without Pi knowing it as a
  fallback; and provider-side eviction before the lifetime ends.
- Cancelling a run that has started, or compacting it first, makes its request
  fail while Pi prepares it. Another extension that replaces the whole message list in
  `context_with_system` without reading it undoes that. The guard then aborts
  the run, which drops queued messages, but only if the provider exposes
  `before_provider_request`.
- Not asked about: prompts and messages sent while the agent is running, and
  print or JSON mode, where there is no dialog.
- In RPC mode the client must answer Pi's extension UI requests, or a guarded
  prompt waits for the confirmation indefinitely.
- After a compaction Pi does not know the context size until the next
  response, so that first request is not asked about.

## Develop

```sh
npm install
npm test
```

To try a checkout, add its path to `packages` in Pi's `settings.json`.

## License

MIT
