# Changelog

## 0.11.1

- "Compact and send" in a run that has started no longer summarizes the message that started it when large messages arrive while the question is open. It is now also offered when that message is itself larger than the recent history Pi keeps.

## 0.11.0

- "Compact and send" is also offered once a run has started: when a system prompt section changed, or when another extension started the run. Pi compacts, then sends the same messages.
- A failed reply that Pi dropped from the context no longer counts as an edit to earlier context.

## 0.10.0

- An extension that already decided about a cache miss can start a run without a question: `details: { cacheMissDecided: true }` on the message that starts it.

## 0.9.0

- The footer shows `⚠ cache gone` while Pi is idle and the next prompt on a guarded model would be asked about.

## 0.8.0

- On claude-bridge, the confirmation also appears when the thinking level changed since the last response, when the last run was cut off during a tool call, and when a system prompt section changed, such as rules edited before a reload. The miss notice names the first two instead of "unknown".
- Each "cache miss" log line names its causes, without excerpts.

## 0.7.1

- Cancelling a run that another extension started keeps every message that arrived while the question was open, and no longer cancels a running compaction.
- Pi exits while such a question is open.
- "Send anyway" queues your prompt when another run started meanwhile, instead of failing. When a prompt cannot be sent for that reason, it returns to the editor with a warning.
- Questions appear one at a time.

## 0.7.0

- The confirmation also appears when another extension starts a run, such as an alert or a finished background job. Cancelling stops the run before its first request and keeps the message in the transcript.

## 0.6.0

- A log in `~/.local/state/pi-cache-guard/` records why the guard did or did not ask, your answers, settings changes and failures.

## 0.5.0

- Several fallback models: the confirmation offers a switch to each. `fallback` in the config file is now a list; a single model still works.

## 0.4.0

- The confirmation offers "Compact and send": it compacts the conversation, then sends the prompt.

## 0.3.0

- Optional cache miss diagnostics for guarded or all models, with fingerprints or compressed request pairs. Captures stay until manually removed.

## 0.2.0

- After a cache miss on a guarded model, a transcript notice names the cause: prompt sections,
  tools, compaction, context edits, a model change or idle time.

## 0.1.0

- Initial release: a confirmation before a large-context request on a guarded
  model is likely to miss the prompt cache, and the `/pi-cache-guard` menu.
