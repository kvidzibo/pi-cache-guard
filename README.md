# Pi Cache Guard

Asks before a large request on an expensive model misses the prompt cache in
[Pi](https://pi.dev). Coming back to a 150k-token conversation after the cache
has expired re-bills the whole context at the full input price; the guard stops
the prompt first and lets you send it anyway, switch to a cheaper model, or
cancel. When a request on a guarded model misses the cache anyway, a transcript
notice says why.

[GitHub](https://github.com/kvidzibo/pi-cache-guard)

```text
Cache guard: this request is likely to miss the prompt cache
anthropic/claude-fable-5-2 · 143k tokens of context · idle for 12m, cache lifetime 5m

→ Send anyway
  Switch to anthropic/claude-opus-5-5 and send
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
| Guard | on | Turns the confirmation and the miss notice on or off. |
| Guarded models | none | Models to ask about and to explain misses for, picked from the models available to you. Other models are never interrupted. |
| Context threshold | 100k tokens | Ask only when the context is at least this large. Accepts `100000`, `100k`, `1.5m`. |
| Fallback model | none | Adds "Switch to … and send" to the confirmation. |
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
  "fallback": "anthropic/claude-opus-5-5",
  "cacheLifetimeSeconds": 3600
}
```

`cacheLifetimeSeconds` accepts any positive number of seconds; leave it out for
`auto`.

## When it asks

Only when all of these hold for a prompt you send while Pi is idle:

- the guard is on and the current model is guarded;
- the context is at or above the threshold;
- a cache miss is predicted, because since the last completed response on the
  current branch
  - more time passed than the cache lifetime, counting Pi's own
    [cache warming](https://docs.pi.dev/latest/settings) as use,
  - the model changed,
  - the conversation was compacted,
  - earlier context was edited, or
  - there is no completed response at all.

"Switch to … and send" changes the session model, exactly like `/model`, and
sends the prompt. The fallback model starts with a cache miss of its own, at
its own price. "Cancel" and Escape put the prompt back in the editor; attached
images are not restored.

## After a miss

When a response from a guarded model rewrote 20,000 or more prompt tokens and read less
than half of the previous prompt from the cache, a notice in the transcript
names what changed since the previous response:

```text
Cache miss: 21,715 tokens rewritten ($0.22), 9,983 read
  prompt section changed: rules (applied late by the bridge)
  - - Use pinote_propose only for new multi-step work
  + - pinote_add_prs: Append each PR URL right after creating it.
  tools changed: +pinote_add_prs, -pinote_propose (applied late by the bridge)
```

- Causes: changed, added, removed or reordered system prompt sections, with
  the first changed line; added (`+`), removed (`-`) or redefined (`~`) tools;
  compaction; edits to earlier context; a model change; idle time beyond the
  cache lifetime, counting Pi's cache warming as use.
- `unknown` means the session recorded none of these.
- [pi-claude-bridge](https://www.npmjs.com/package/pi-claude-bridge) keeps the
  prompt and tools of a running query until the agent stops, so a change made
  mid-run misses the cache on the next query. Such a change is marked
  `applied late by the bridge`.

The notice is read from the session log, costs no model call and is never sent
to the model. It lists what changed, not what the provider's cache keyed on: a
listed change may be harmless on a provider that caches around it.

## Limitations

- It is a prediction from session history. The provider reports the real cache
  result only in the response, so expect occasional false alarms and misses
  that were not announced.
- Not predicted: changes to the system prompt, the tool set or the thinking
  level, a provider answering with a different model without Pi knowing it
  as a fallback, and provider-side eviction before the lifetime ends.
- Not asked about: prompts sent while the agent is running, messages sent by
  other extensions, and print or JSON mode, where there is no dialog.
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
