# pi-tab-orchestra

A pi extension: orchestrate multiple pi processes as tabs in tmux windows — dispatch tasks to background tabs from an agent session, get automatic report-backs when they finish, and monitor or intervene the whole way through. Run many things in parallel from one session without losing supervision.

## Why

| Pain point | Solution |
|---|---|
| One session can only do one thing — you sit idle while a build runs | `tab_spawn` dispatches the task to a background tab (an independent pi process); your session keeps working, undisturbed |
| Background jobs go dark: no progress, no heartbeat, no way to tell if they died | Delivery is the extension's mechanical duty — the tab's reply is mailed back to the origin session automatically at the end of every turn, with a deterministic board showing the global picture at any time |
| A background job drifting off-course means waiting until it finishes to find out | `tab_steer` interrupts to correct course, `tab_abort` cancels, `tab_remodel` swaps models in place, `tab_urgent` urgently wakes the origin session |

## Quick start

```bash
# 1. Install at user level (tabs rely on it too, to receive task books and mail reports)
ln -s /path/to/pi-tab-orchestra ~/.pi/agent/extensions/pi-tab-orchestra

# 2. Always start pi inside tmux (a hard prerequisite for tab features)
alias pi='tmux new-session -A -s pi-main pi'
```

Then just talk to your agent in natural language:

> "Go fix the login bug in /path/to/api and report back when done."

The agent calls `tab_spawn` to dispatch a new tab and keeps doing whatever else you asked. When the tab finishes, its reply appears in front of you as a card automatically (no extra LLM turn is spent); questions are tagged `@N` for you to answer directly with `@N <reply>`. Check `/tab-board` for the global picture any time, and `/tabs` to switch into a tab and take over yourself.

## A typical workflow

```text
You (origin session)                     Background tab (independent pi process)
│ "go fix the login bug, report back"  │
├── tab_spawn ─────────────────────→    reads code, writes tests, fixes bug
│ keep refactoring, zero interruptions │ done, turn ends
│ ←── card appears: "fixed, commit abc123"
│ `/tab-board` for the big picture ──→  (or still running: watch its meters)
│ `@1 also add a changelog entry` ──→   gets the follow-up, keeps working
└── `/tabs` to switch in and take over   (or `/handoff` for a briefed switch)
```

## Features

**Dispatch & automatic report-back** — `tab_spawn` supports three modes: clean (new task) / adopt (resume an old session) / carry (a fork carrying full context). Delivery is zero-LLM, passes the tab's reply through verbatim, and lazily injects it into the origin's context. Task books can pin a `model` and a `toolPolicy` (readonly / allowlist / denyRules — a machine-enforced task boundary).

**Deterministic board** — `tab_board` / `/tab-board`: one line per tab (phase, turns, run age, context watermark) plus a counter line (`pending N / unread M / ⚑ / anomalies`) at a glance. `--full` unfolds history; `label/status/q/debt` combine as filters; `debtIds=true` prints a pure acceptance checklist (`deliveryId | kind | subject`, feedable straight into `tab_ack`); `detail=true` is a pure archaeology view. Zero LLM. When filtering by label, the board's own seat line is omitted.

**Process observation** — `tab_history` reads a tab's session file directly (append-only; zero cooperation needed; never disturbs a running tab): dialogue / process / branch views, `q` content search, incremental `fromTurn` cursors.

**Process intervention** — `tab_steer` (interrupt with a correction) / `tab_message` (append a task to an idle tab via a durable downlink queue) / `tab_abort` (cancel the turn, keep the window) / `tab_remodel` (swap models in place when a provider misbehaves, without losing the tab's memory) / `tab_close` (two grades of close, reason required and audited).

**Urgent wake** — `tab_urgent`: when things go wrong on the tab side, it can urgently wake the dispatching session — through a closed channel of exactly four reason codes (evidence expiring / an irreversible operation left half-open / an approaching deadline / data being lost), with mechanical throttling against abuse.

**Supervision & disposition** — a resident watchdog watches only the five pure-anomaly signals (err-burst / provider-error / tool-void-burst / out-stuck / turn-hung); status reminders never alert, they only show up on the board. `tab_ack` is the disposition ledger for deliveries (delivered / owed / follow-up / abandoned); dead letters and GC are handled with a single `--void-stale` / `--gc-*`.

**Everything managed by default** — any pi window running in tmux is automatically claimed into the board and the tool surface (source: "auto", within ~15s, at most 3 windows per beat) — no `/attach` needed. Only windows the user explicitly excludes are off-limits: `/detach <windowId>` (temporary or persistent, process untouched) or `PI_PPS_UNMANAGED_WINDOWS="@1,@5"` (persistent env exclusion). Non-pi windows (bash, vim, etc.) are out of scope.

**Manual collaboration is a first-class citizen too** — `/tabs` to open/switch/close/exclude windows manually, `/attach` to re-manage a detached window, `/handoff` to switch the foreground with a mechanical handoff brief (an automatic receipt is generated when you come back), and `tab_reopen` to re-open an old session with zero injected messages, just for browsing.

### Discipline & boundaries

- **Tab form is the only form**: without tmux there are no tab features — an explicit error, never an in-process fallback
- **Delivery never relies on model discipline**: delivery is the extension's mechanical duty on the `agent_settled` hook (zero LLM); even if a tab forgets to tag its reply, it falls back to "conclusion" — the verbatim text always reaches the user, never dropped or delayed
- **Managed by default; exclusion must be explicit**: pi windows join the board and tool surface automatically; only windows excluded via `/detach` or `PI_PPS_UNMANAGED_WINDOWS` are unmanageable (`/attach` re-manages them). The hard edges don't move: the user's foreground window and the extension's own window are never closed, and `tab_close` requires a reason that is audited
- **Urgent wake is a closed channel**: `tab_urgent` accepts exactly four reason codes, is throttled to one call per 10 minutes and 3 per tab per day, and every wake must be post-mortemed with facts
- **Alerts never lie**: the watchdog only watches the five pure-anomaly signals and states facts — it never takes action or generates content; status reminders belong on the board, never in alerts

### Additional signal (presentation surface = mail, not the board)

- **spawn-vanished (a sixth signal, decided 2026-11-28)**: detects workers that die at birth — a tab that exits between spawn and the extension's `session_start` (snapshot not yet built, task book not yet consumed) is structurally invisible to the five signals. Detection: 60s after the spawn event lands (override with `PI_PPS_WD_SPAWN_VANISHED_SEC`), a single-point check (no polling) — if the ctl snapshot file exists OR a downlink-consume event has landed, the pending detection is silently withdrawn; otherwise it fires. Manual windows are not observed. Presentation: a watchdog mail straight to the dispatching PM seat, never onto the board's anomaly surface (a dead window has no live row; mail is the only clean exit). Events land in `watchdog/events.json` (kind `spawn-vanished`), annotatable as real/false-alarm via `watchdog_events`. Code: `watchdog/spawn-vanished.ts`; the five-signal taxonomy is unchanged — this is an additional presentation surface.

### Session migration & multi-project

- `/switch-here <path>`: move the current session to another project **in place** (no new tab, no new pane)
- `/switch-project <path>`: open a new tab in another project (or pick an old session to adopt)
- `migrate_sessions`: migrate historical session files into a target project and fix their headers (for project renames / merged directories)

## Prerequisites & caveats

- pi must run inside tmux; otherwise tab features are unavailable (explicit error, no fallback)
- A session file can be opened by at most one pi process at a time (ownership gatekeeper + fail-closed session locking; duplicate dispatches and double claims are refused)
- **Use labels/project paths for persistent references; `@N` only for immediate actions on the window you're looking at right now** (decided 2026-11-29): `@N` is a tmux window id, not an index — after a session is replaced by `/resume` or `/new`, stale memories of "what @N was" are untrustworthy. Every windowId entry point verifies the live session inside the window (mechanical probe) and refuses mismatches, returning the true identity (label / project / seat / short session id) in the receipt
- After upgrading the extension, reload pi / restart `pi-web-sessiond` (long-lived host processes don't refresh their module cache; the new watchdog self-checks versions and stops itself with a notice on mismatch)
- Dependencies: tmux, and a globally installed pi

## Documentation

Internal design docs (Chinese) live in the private workspace repo; this public release ships code + this README. Full usage guide: coming soon.

## Quick reference

| Tool / command | One-liner |
|---|---|
| `tab_spawn` | dispatch a new tab (clean / adopt / carry; pin model & task boundary) |
| `route` / `go` | switch with a relay envelope (required) / pure focus switch (zero delivery) — multi-window same-project addressing only accepts the steward seat (seat=pm); non-steward windows are marked "deputy" on the board |
| `tab_message` | append a task to an existing tab (without interrupting its current turn) |
| `tab_history` | pull a tab's process / dialogue / branch views (zero cooperation needed) |
| `tab_steer` / `tab_abort` | interrupt with a correction / cancel the turn (process stays in its window) |
| `tab_remodel` / `tab_urgent` | swap models in place / urgent wake via closed reason codes |
| `tab_board` / `/tab-board` | deterministic lifecycle board (same name, same source) |
| `tab_ack` | delivery disposition ledger (works online and offline) |
| `tab_note` / `tab_reopen` | free-form notes / re-open an old session with zero injection |
| `/tabs` / `/detach` / `/attach` | manual open/switch/close / exclude a window (process untouched) / re-manage |
| `/handoff` / `/handoff back` | foreground switch with a brief / automatic receipt on return |
| `/switch-here` / `/switch-project` | move in place / open a tab in another project |
| `watchdog_events` | annotate alerts as real/false-alarm, accumulating threshold-calibration data |

Naming note: `tab_spawn` is the canonical name for dispatching — after the v2 narrowing it only spawns new child tabs and no longer "switches" the current session; the old `switch_project` name survives only as a deprecated schema-compatible alias. `return_project` / `ask_user` are retired: delivery is the extension's mechanical duty — a tab ending its turn IS the delivery.

## Origin turn budget (soft reminder)

The commanding seat (origin / PM seat) counts **non-read-only tool calls** per turn; from the 3rd call onward a reminder line is appended to that tool's result (suggesting `tab_spawn`) — **reminder only, never a hard block** (hard blocking is retired). The user sees it too: a persistent status-line counter `budget N/3` (with `⚠` at threshold), plus a one-shot notice on the crossing turn.

- **Counting = exemption list**: `read/grep/find/ls` and the extension's own tools (`tab_*`/`tab_ledger`/`list_*`/`route`/`go` etc.) are exempt; **anything not listed counts** (bash/edit/write and any third-party extension tools such as web_search/MCP).
- **Activation = seat**: origin seats and registry-pinned `seat=pm` seats enable it; pure worker seats don't (they're governed by toolPolicy); legacy unpinned records conservatively don't enable it.
- Config precedence: env `PI_TAB_ORCHESTRA_ORIGIN_BUDGET` (JSON, full override) > project-level `.pi/origin-budget.json` > built-in defaults; fields: `enabled` / `softThreshold` / `exemptTools`. **Explicit off**: `{"enabled": false}` (file or env).
- Legacy config compatibility: `longTools` (blacklist semantics) merges into `exemptTools` as a union — no crash, never becomes "all exempt"; `hardThreshold` / `maxConsecutiveBlocks` are retired and silently ignored.
- The watchdog's activation follows the same seat criterion (PM seats also run a watchdog; pure worker seats don't — tab-side anomalies go through the errorWatcher path instead).

### Violation governance, two layers

The soft reminder is a **within-turn** signal (counters reset each turn) — in practice a PM seat kept powering through 16 front-loaded reminders in one turn, partly because of "amnesia between turns". Two layers close that gap:

- **Layer A — startup injection**: turn end writes the final violation count to `STATE_ROOT/violation-state.json`; if the previous turn reached the **escalation tier** (≥ soft threshold + 2), `session_start` injects a `tab-violation-recall` discipline recap card (doesn't touch the turn, costs no wake budget). It expires the moment the user speaks: the card only talks about the previous turn. Corrupt / missing / legacy-format files are treated as zero violations (never blocks startup).
- **Layer B — wake gating**: when the previous turn crossed the escalation tier, idle board wakes still happen, but the tail changes from "please dispose or continue" to "this turn is dispatch/read-only — run long actions in the background or via a tab", traced as `wake-gate reason=violation-gate:N`. **Turns started by genuine user input are never gated**; a turn with zero violations resets the counter and lifts the gate.

## Development

```bash
npm test                          # pure-function unit tests (node:test)
node scripts/e2e-tabs.ts          # no-model e2e: spawn / readiness / paste
npx tsx scripts/e2e-adopt.ts      # no-model e2e: default-managed claim/detach/attach, isolated tmux fixture
debug: PI_PPS_DEBUG=1             # internal diagnostics to stderr (silent by default)
```

### Smoke scripts (`scripts/` — re-run in the same commit when changing product behavior)

Two categories: **zero-model smoke** (12 items, isolated tmp fixtures, no model calls, no tmux — `npm run smoke` runs this batch) and **real-machine e2e** (`e2e-*`, `smoke-qchannel-tui.mjs`; need tmux, some need a real model; run manually as needed). One straggler, `smoke-reopen.ts` (`node --test` form, no tmux, no model, runnable standalone; classification pending).

```bash
npm run smoke                     # full zero-model smoke (12 items, individually accounted, ~11–18s)
npx tsx scripts/run-smoke.ts smoke-counts smoke-board   # run a subset
node scripts/e2e-route.ts         # real-machine e2e example (isolated tmux socket, zero model)
```

`npm run smoke` runs `scripts/run-smoke.ts`: serially, one by one — **exit code 0 AND a conclusion marker in the output** is required to count as passing (silent green = failure); each script has a minimum assertion count (guards against quietly deleting assertions); a 90s timeout kills the whole batch; the runner injects `PI_PPS_TEST=1` + event project `smoke-junk` + an isolated fallback STATE_ROOT (`.tmp/`). Real-machine e2e (`e2e-*`, `smoke-qchannel-tui.mjs`) is not part of this entry point and runs manually as needed.

#### What each script guards / what needs tmux

**None of the 12 smoke items need tmux, a model, or a pi process** — they run in isolated tmp fixtures (`mkdtemp` + fallback `STATE_ROOT`). tmux appears only in fixture text and fake stand-ins (e.g. `smoke-board-zones` hand-builds an `OwnershipContext`, `smoke-downlink` uses a `fakeTmux`).

| Script | What it guards (change the assertions in the same commit if the behavior changes) |
|---|---|
| `smoke-17.ts` | envelope structure (required fields / missing-field dash / truncation markers), §6 disposition ledger (record → ack five outcomes → idempotency → open items), §8-4 system notification enqueue |
| `smoke-align.ts` | COMM-ARCH-V2 alignment: recipient lists, lazy-injection budget folding, dead-letter semantics, `from=user` authorship markers |
| `smoke-board.ts` | `tab_board` tool path ≡ `/tab-board` command path, line by line (+ non-empty rendering, and a negative control: missing ownership must produce a diff) |
| `smoke-board-zones.ts` | board three-zone presentation (live / debt / folded history) + liveness-check row semantics |
| `smoke-counts.ts` | injection surface is zero-rewrite (prefix bytes unchanged, zero `context_edit`), `turn_end` boundary, `countsLine` as the ⚑ source of truth |
| `smoke-delivery.ts` | `agent_settled` → mechanical delivery full loop (three kinds + unclassified fallback) |
| `smoke-downlink.ts` | window creation vs. delivery separation, task book injected verbatim, exactly-once pickup, per-session queue isolation, downlink TTL cleanup |
| `smoke-guard20-coexist.ts` | guard 20 narrowing × seat uniqueness (PM coexisting with a live worker of the same repo is allowed, PM is not relaxed, worker × worker is mutually exclusive) |
| `smoke-origin-budget.ts` | origin turn budget: on a config-free fixture the 3rd long action emits a soft reminder without blocking; legacy config fields are tolerated and ignored |
| `smoke-retire.ts` | **retired ≠ removed**: three retired surfaces are still registered in the runtime registry, description = retirement semantics, `execute` has no delivery side effects (zero delivery primitives in-body), `--close` preserved, harvest removed, settle wired |
| `smoke-seat-pm.ts` | SEAT-SINGLE-PM path A: a live steward seat in the same project refuses a new PM seat; `go` focus switch does zero downlink |
| `events-smoke.ts` | event log vs. legacy storage on a real machine (`downlink`/`consume` same id, same order) |

**Not in `npm run smoke`** (need tmux / a real model, so manual as needed; or classification pending):

| Script | Needs |
|---|---|
| `e2e-tabs.ts` / `e2e-marker.ts` / `e2e-route.ts` | **tmux** (boots a real pi TUI to verify readiness / breadcrumbs / routing), **zero model** |
| `e2e-adopt.ts` | **tmux** (default-managed: auto-claim / `/detach` / `/attach` re-manage / own seat not claimed), **zero model**; `/tmp` isolated fixture (temp HOME + `PI_CODING_AGENT_DIR`) |
| `e2e-model.ts` / `e2e-handoff.ts` | tmux + **real model** (runs a real model turn to verify `--model` / handoff briefs) |
| `smoke-qchannel-tui.mjs` | tmux + two real pi processes + a real model (question → reply → @me full chain) |
| `smoke-reopen.ts` | no tmux, but `node --test` form (runnable standalone; classification pending) |

**Change what, run what**: touching `board/`, `domain/`, `delivery/`, `dispatch/`, `infra/`, `tools/`, `handlers.ts`, `commands.ts` or any script → always run `npm run smoke`.

Discipline (see the internal design docs for the full record):

- Script assertions describe **current product behavior**: product-semantics changes (refactored paths, parsing semantics, field/entry retirement) must update the script assertions in the same commit; guards left broken are "guards that broke themselves".
- Never change product code to make a script pass; report product defects instead of patching them inside the script's commit.
- Isolated fixtures are a hard requirement: `mkdtemp` + `PI_TAB_ORCHESTRA_STATE_ROOT`/ledger dirs pointed at tmp; never write the real `~/.pi/agent/pi-tab-orchestra`.

Full-loop verification relies on real model calls and real usage. Labels, delivery records, breadcrumbs and other state for new sessions live in `~/.pi/agent/pi-tab-orchestra/`; format changes must stay backward-compatible (old tab processes may still be running).

## License

MIT — see [LICENSE](LICENSE).
