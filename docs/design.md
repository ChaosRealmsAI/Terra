# How Terra dispatches work

A chat owns its tasks. The Mac is the only place that starts Codex or commits chat state. The phone subscribes to changes and asks the Mac for the latest page.

```mermaid
flowchart LR
  A[Mac chat] --> B[Terra service]
  B <-->|JSON-RPC over stdio| C[Codex App Server]
  B <--> D[(SQLite and attachments)]
  B --> E[Background commands]
  B --> F[Subagents]
  B --> G[Monitors and schedules]
  E & F & G --> H[Events for the owning chat]
  H --> B
  P[Android] <-->|WSS| R[Your relay]
  R <-->|WSS| A
```

## A request from start to finish

1. The desktop commits a delivery to the outbox before writing to the provider. A message is marked as received only after an acknowledgement.
2. Inside a Codex turn, Terra supplies the registered tools and a scoped `additionalContext` entry. Existing account and workspace instructions still apply. The [Terra skill](../src-tauri/skills/terra-subagent/SKILL.md) is the only skill shipped with the app.
3. The parent can dispatch a child, start a background command, begin monitoring or set a reminder. The task board follows the selected root chat. Switching roots leaves the other root’s work running.
4. Results enter a queue owned by the receiving chat. While busy, Terra can add instructions through `turn/steer` with the expected turn ID. While idle, it can start a new turn. A confirmed end-of-turn race can be retried as a new turn. An ambiguous delivery is held for review.
5. Codex receives a compact summary. Full results remain available on demand. Human messages take priority over automatically delivered notifications.

Repeated events are grouped for 650 ms, separated by at least five seconds and capped at six automatic batches per receiving chat per rolling minute. Each summary carries at most eight events and a 16 KiB content budget. See [notification handling](../src-tauri/src/notifications.rs) and [session delivery](../src-tauri/src/session.rs).

| Identifier | Meaning |
| --- | --- |
| `terra_id` | A conversation in Terra. Reuse it to continue a child. |
| `session_id`, `thread_id` | Provider identifiers. Keep the provider, account and host bound to the same thread. |
| `task_id`, `dispatch_id` | Two names for a task. A follow-up has a fresh task ID. A repeating monitor or schedule keeps its original ID. |
| `notification_id` | A single result. Deduplicate by this ID. |
| `batch_id` | Groups notifications delivered in one envelope. |

## What the activity indicator means

The [Codex App Server protocol](https://developers.openai.com/codex/app-server/) provides turn and item events. The desktop service computes one activity field for both interfaces. The presence of an active turn is a separate control signal.

| What you see | Why |
| --- | --- |
| Connecting | A new message is queued and waiting for the session. |
| Working | A current-turn start, output delta or other progress event occurred within ten seconds. While a reply streams, the bubble itself shows progress. |
| Awaiting updates | The turn is still open but no recent progress is visible, or a final answer has arrived. You may still send or stop. |
| Compacting context | A `contextCompaction` item started. Its explicit lifecycle takes priority over the ordinary quiet timeout. Completion leaves one receipt in the timeline. |
| Waiting | Codex has asked for input or approval. |

These signals describe observed activity. They cannot determine how much computation is happening inside a model. Child activity belongs on the task board. Old turns, network keepalives and usage updates cannot restart the main chat animation.

## Accounts and execution

The desktop finds `codex` and the optional `wcodex` launcher in standard local binary directories and the process search path. A launcher must be an executable that accepts the Codex App Server arguments. A shell-only alias is insufficient. Use your own local account configuration. Terra avoids forwarding launch-time agent identifiers and API keys into a new agent process.

Optional Windows dispatch uses existing SSH configuration. The source allowlist in [windows.rs](../src-tauri/src/windows.rs) contains example aliases `terra-build` and `terra-windows` with a default `C:\Workspace` working directory. Set up the corresponding SSH aliases, trusted host keys, directory and compatible CLI launchers yourself before requesting remote work. SSH dispatch is independent of phone pairing. A Windows desktop app is outside the current release.

## Local state and recovery

The Mac keeps its library and delivery receipts in `~/Library/Application Support/studio.terra.client/terra.sqlite3`, along with app-managed files in the same application data directory. Codex also retains its own records according to your setup. The service validates thread ownership when following local transcripts. Successful ordinary tool traces are omitted from the main timeline.

A paired phone fetches the same chat in pages. Its grant determines which controls, attachments and details it can request. Changes trigger incremental updates. Repeated write requests reuse a receipt ID. A stale Stop cannot target the next turn. Renaming changes Terra’s title. Deletion requires the expected title, timestamp and explicit confirmation. A busy chat or child blocks deletion. Removing the last chat creates an empty one.

Schedules need a running Mac and Terra. Closing the window keeps the app in the menu bar. Quitting or sleeping can interrupt jobs and delay scheduled work. Review interrupted deliveries before resuming them.
