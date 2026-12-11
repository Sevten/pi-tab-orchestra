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

agent 调 `tab_spawn` 派遣新 tab，本会话继续干别的；tab 修完的回复会作为卡片自动出现在你面前（不触发额外的 LLM 回合），问题会带提问编号（`@n`），你直接答 `@n <答复>` 即可送达该 tab（编号与 tmux 窗 id 无关）。随时 `/tab-board` 看全局，`/tabs` 切进 tab 亲自接管。夜里想让空闲注入自动唤醒？`/unattended on`（**按项目**：作用于当前项目，无参形式回显「unattended [<项目>]： on|off」；状态落盘 state root 的 `unattended-projects.json`，跨进程+重启保留；只保留显式 on|off，无裸切换；`PI_PPS_UNATTENDED=1` 只作为无条目项目的首次缺省）。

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

**Dispatch & automatic report-back** — `tab_spawn` supports three modes: clean (new task) / adopt (resume an old session) / carry (a fork carrying full context). Delivery is zero-LLM, passes the tab's reply through verbatim, and lazily injects it into the origin's context. Task books can pin a `model`. There is deliberately NO in-worker sandbox: the real boundary for dispatched work is the G3 dispatch gate + delivery verification (commit diff) + task-book discipline (ruling 2026-12-09: a declared-but-unenforced policy is worse than none).

**Obligation ledger (U3)** — every tab writes `report-ready` at every turn end (unconditionally, every role; user-typed turns — interactive AND rpc — are `origin:user` and never obligations). Pending = ready − acked by turnId, answered by the one read point `domain/obligations.ts pendingObligations()` (classification at query time; scoped to the DISPATCHER's session: dlId rows resolve through the downlink origin, dlId-less rows stay in their own project's PM scope; 2h overdue marker, `PI_PPS_OBLIGATION_STALE_MS`). Write failures stay in memory and retry every tick, surfaced as an unwritten-event counter — never a degraded directory. Wake follows the board change rules; the violation classifier never gates obligation wakes.

**Deterministic board** — `tab_board` / `/tab-board`: one line per tab (phase, steps, run age, context watermark); the pending column shows KINDS (`待处置 N（⚑提问 · 结论）`, oldest-age + ⏰ markers); the header is `[tab 看板] 活窗 N` + state suffixes (anomalies show on row status as `⚠异常`). `--full` unfolds history; `label/status/q/debt` combine as filters; `debtIds=true` prints a pure acceptance checklist (`deliveryId | kind | subject`, feedable straight into `tab_ack`); `detail=true` is a pure archaeology view. Zero LLM. When filtering by label, the board's own seat line is omitted.

**Process observation** — `tab_history` reads a tab's session file directly (append-only; zero cooperation needed; never disturbs a running tab): dialogue / process / branch views, item-level `q` content search, step coordinates (`fromStep`/`toStep` — step = assistant message ordinal; turns are labels only) with incremental `fromStep` cursors and hard output caps (PI_PPS_HISTORY_MAX_BYTES/ENTRIES).

**Process intervention** — `tab_steer` (interrupt with a correction) / `tab_message` (append a task to an idle tab via a durable downlink queue) / `tab_abort` (cancel the turn, keep the window) / `tab_remodel` (swap models in place when a provider misbehaves, without losing the tab's memory) / `tab_close` (two grades of close, reason required and audited).

**Urgent wake** — `tab_urgent`: when things go wrong on the tab side, it can urgently wake the dispatching session — through a closed channel of exactly four reason codes (evidence expiring / an irreversible operation left half-open / an approaching deadline / data being lost), with mechanical throttling against abuse.

**Supervision & disposition** — a resident watchdog watches only the pure-anomaly signals (err-burst / provider-error / tool-void-burst / out-stuck / turn-hung / tool-loop / output-repetition / abn-turn-end); status reminders never alert, they only show up on the board. `tab_ack` is the disposition ledger for deliveries (delivered / owed / follow-up / abandoned); `all:true` disposes the session's whole backlog in one call with one acked event PER TURN (never merged); dead letters and GC are handled with a single `--void-stale` / `--gc-*`.

**默认全纳管** — 任何 tmux 里跑着的 pi 窗口都被自动认领进看板与工具面（来源标「自动」，约 15s 内，每拍至多 3 窗），无需 `/attach`；用户显式说「不让碰」的窗才例外：`/detach <tab>`（按 T 号或 label；临时/持久，进程不动）或 `PI_PPS_UNMANAGED_WINDOWS` env 持久排除（tmux 窗 id 形态——tmux 协议层自证）。非 pi 窗口（bash/vim 等）不在纳管范围。

**Manual collaboration is a first-class citizen too** — `/tabs` to open/switch/close/exclude windows manually, `/attach` to re-manage a detached window, `/handoff` to switch the foreground with a mechanical handoff brief (an automatic receipt is generated when you come back), and `tab_reopen` to re-open an old session with zero injected messages, just for browsing.

### Discipline & boundaries

- **Tab form is the only form**: without tmux there are no tab features — an explicit error, never an in-process fallback
- **Delivery never relies on model discipline**: delivery is the extension's mechanical duty on the `agent_settled` hook (zero LLM); even if a tab forgets to tag its reply, it falls back to "conclusion" — the verbatim text always reaches the user, never dropped or delayed
- **Managed by default; exclusion must be explicit**: pi windows join the board and tool surface automatically; only windows excluded via `/detach` or `PI_PPS_UNMANAGED_WINDOWS` are unmanageable (`/attach` re-manages them). The hard edges don't move: the user's foreground window and the extension's own window are never closed, and `tab_close` requires a reason that is audited
- **Urgent wake is a closed channel**: `tab_urgent` accepts exactly four reason codes, is throttled to one call per 10 minutes and 3 per tab per day, and every wake must be post-mortemed with facts
- **Alerts never lie**: the watchdog only watches the pure-anomaly signals and states facts — it never takes action or generates content; status reminders belong on the board, never in alerts

### Additional signal (presentation surface = mail, not the board)

- **spawn-vanished (an additional signal, decided 2026-11-28)**: detects workers that die at birth — a tab that exits between spawn and the extension's `session_start` (snapshot not yet built, task book not yet consumed) is structurally invisible to the pure-anomaly signals. Detection: 60s after the spawn event lands (override with `PI_PPS_WD_SPAWN_VANISHED_SEC`), a single-point check (no polling) — if the ctl snapshot file exists OR a downlink-consume event has landed, the pending detection is silently withdrawn; otherwise it fires. Manual windows are not observed. Presentation: a watchdog mail straight to the dispatching PM seat, never onto the board's anomaly surface (a dead window has no live row; mail is the only clean exit). Events land in `watchdog/events.json` (kind `spawn-vanished`), annotatable as real/false-alarm via `watchdog_events`. Code: `watchdog/spawn-vanished.ts`; the pure-anomaly-signal taxonomy is unchanged — this is an additional presentation surface.

### abn-turn-end (watchdog-abn-turn-end, 2026-12-08)

- **Definition**: the twin of turn-hung — turn-hung covers "never finished"; abn-turn-end covers "ended, but ended wrongly": the last completed turn closed with an abnormal provider stop reason and the agent settled into idle, where turn-hung never applies (its gate is phase ≠ idle), silent-idle stays retired (never alerts), and idle self-exit defaults to 24h — the exact blind window that made the T8010 incident (2026-12-02: final assistant message stopReason=`length`, an output-token-cap truncation, then 4.5h with zero alerts) invisible.
- **Criteria closed-set (evidence-first)**: only the truncation-family stop reason (`length`; the family lives in `domain/abn-turn-end.ts` `TRUNCATION_STOP_REASONS` and grows only with incident evidence). A "ctx usage high" criterion and an "empty finish" criterion were evaluated and **dropped** — no incident evidence supports them (T8260's ctx-97.8% abort is the compaction pre-abort mechanism, a normal abort family). New criteria must cite an incident before being added (`ABN_TURN_CRITERIA` array, each entry carries its evidence citation).
- **Boundaries**: pure agent health only — the detector (`domain/abn-turn-end.ts`) reads the session reading (same reader as pending.ts) and the watchdog path reads the snapshot's `lastStopReason`; it never consults contracts, pending, or deliveries. Mid-turn shapes (last meaningful message is a toolResult or a tool-calling assistant) never fire; `aborted` (normal abort family) does not fire; a normal `stop` never fires (snapshot clears the value each turn, so it never leaks across turns).
- **Emission & dedupe**: fires once per abnormal turn — dedupe is bound to the turn anchor (`abnTurnAlerted` in `watchdog/state.json`, survives restarts); a new abnormal turn alerts again. Presentation: board anomaly face (E2_KINDS) + first-report + urge, recipients via the existing report-target resolution; no new routing. Locks: `test/abn-turn-end.test.ts` ×13.

### Session migration & multi-project

- `/switch-here <path>`: move the current session to another project **in place** (no new tab, no new pane)
- `/switch-project <path>`: open a new tab in another project (or pick an old session to adopt)
- `migrate_sessions`: migrate historical session files into a target project and fix their headers (for project renames / merged directories)

## Prerequisites & caveats

- pi 必须运行在 tmux 内，否则 tab 功能不可用（明确报错，无降级）
- 一个会话文件同时只能被一个 pi 进程打开（ownership 守门 + session 锁 fail-closed，重复派遣/双 claim 会被拒绝）
- **tab 寻址 = T 号 / label / 项目路径；tmux 窗 id（`@N`/`%N`）已彻底退役**（2026-12-01 拍板，承接 2026-11-29 拍板与 TAB-IDENTITY 规格）：所有工具的目标参数是 `tab`（T 号、label 精确/唯一前缀、或项目路径）；传窗 id/pane id 明确拒绝且回执带真身份（该窗现行 T 号 + label，fail-closed 迁移自 2026-11-29 绑定核验）。T 号绑定 sessionId 而非窗口：换窗保号、换会话作废；`/resume`、`/new` 换掉会话后旧引用不可信——机械探针核验窗内现行 session，绑定不符拒绝；看板序号列即 T 号，所见即所寻址。输出面同步收敛（winid-residue 单 2026-12-04）：回执/清单/注入文案（kickoff 告警、信封头、投递卡）一律以 「label (T12)」 形态示身份，窗 id 不再出现在任何输出面——结构闸门 test/winid-surface.test.ts 锁死（白名单外不得插值 windowId）；输入寻址面不变（/attach|/detach 仍接受窗 id 形态）
- 升级扩展后需重载 pi / 重启 `pi-web-sessiond`（长宿主进程的模块缓存不自动刷新；新版 watchdog 有版本自保，发现不一致会自停并提示）
- 依赖：tmux、全局安装的 pi

## Documentation

Internal design docs (Chinese) live in the private workspace repo; this public release ships code + this README. Full usage guide: coming soon.

## Quick reference

| Tool / command | One-liner |
|---|---|
| `tab_spawn` | 派遣新 tab（clean / adopt / carry，可钉模型与任务边界） |
| `route` / `go` | 带话切换（接力信封必填）/ 纯切现场（零投递）——同项目多窗只认管家正席（role=pm），非管家窗看板标「·副管家」 |
| `tab_message` | 给已有 tab 追加任务（不打断当前回合） |
| `tab_history` | 拉取 tab 的过程/对话/分支视图（零协作前提）；步坐标 fromStep/toStep（step = assistant message 序号），回合只作标签；q 条目化；总量上限 PI_PPS_HISTORY_MAX_BYTES/ENTRIES |
| `tab_steer` / `tab_abort` | 打断纠偏 / 中止回合（进程留窗） |
| `tab_remodel` / `tab_urgent` | 原地换模型 / 封闭理由码紧急直唤 |
| `tab_board` / `/tab-board` | 确定性生命周期看板（同名同源） |
| `tab_ack` | 投递处置台账（单回合 / `all:true` 整会话逐回合处置） |
| `tab_note` / `tab_reopen` | 自由笔记 / 零注入重开旧会话 |
| `/tabs` / `/detach` / `/attach` | 手动开关切换 / 排除纳管窗（进程不动）/ 重新纳管 |
| `/handoff` / `/handoff back` | 带简报切前台 / 回切自动出回执 |
| `/switch-here` / `/switch-project` | 原地迁项目 / 新项目开 tab |
| `watchdog_events` | 标注告警真伪，攒阈值校准数据 |

Naming note: `tab_spawn` is the canonical name for dispatching — after the v2 narrowing it only spawns new child tabs and no longer "switches" the current session; the old `switch_project` name survives only as a deprecated schema-compatible alias. `return_project` / `ask_user` are retired: delivery is the extension's mechanical duty — a tab ending its turn IS the delivery.

## Origin turn budget (soft reminder)

The commanding seat (origin / PM seat) counts **non-read-only tool calls** per turn; from the 3rd call onward a reminder line is appended to that tool's result (suggesting `tab_spawn`) — **reminder only, never a hard block** (hard blocking is retired). The user sees it too: a persistent status-line counter `budget N/3` (with `⚠` at threshold), plus a one-shot notice on the crossing turn.

- **Counting = exemption list**: `read/grep/find/ls` and the extension's own tools (`tab_*`/`tab_ledger`/`list_*`/`route`/`go` etc.) are exempt; **anything not listed counts** (bash/edit/write and any third-party extension tools such as web_search/MCP).
- **Activation = seat**: origin seats and registry-pinned `seat=pm` seats enable it; pure worker seats don't (they aren't the commanding role); legacy unpinned records conservatively don't enable it.
- Config precedence: env `PI_TAB_ORCHESTRA_ORIGIN_BUDGET` (JSON, full override) > project-level `.pi/origin-budget.json` > built-in defaults; fields: `enabled` / `softThreshold` / `exemptTools`. **Explicit off**: `{"enabled": false}` (file or env).
- Legacy config compatibility: `longTools` (blacklist semantics) merges into `exemptTools` as a union — no crash, never becomes "all exempt"; `hardThreshold` / `maxConsecutiveBlocks` are retired and silently ignored.
- The watchdog's activation follows the same seat criterion (PM seats also run a watchdog; pure worker seats don't — tab-side anomalies go through the errorWatcher path instead).

- **计数口径 = 豁免制**：豁免 `read/grep/find/ls` 与本扩展自有工具（`tab_*`/`tab_ledger`/
  `list_*`/`route`/`go` 等），**未列出的工具一律计数**（含 bash/edit/write 与任何第三方
  扩展工具如 web_search/MCP）。
- **启用口径 = 角色**：origin 与 registry 角色 `role=pm` 启用；纯 worker 不启用
  （不是指挥角色）；无钉座老记录保守回退不启用。
- 配置优先级：env `PI_TAB_ORCHESTRA_ORIGIN_BUDGET`（JSON 整体覆盖）>
  项目级 `.pi/origin-budget.json` > 内置默认；字段：`enabled` / `softThreshold` /
  `exemptTools`。**显式关闭**：`{"enabled": false}`（文件或 env）。
- 老配置兼容：`longTools`（黑名单语义）按并集并入 `exemptTools`，不崩、不会变成全豁免；
  `hardThreshold` / `maxConsecutiveBlocks` 已退役，静默容忍忽略。
- watchdog 启用口径同此角色判据（PM 也起 watchdog；纯 worker 不起，tab 侧异常走
  errorWatcher 原路）。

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

### Real-shape regression fixtures (settle-prod)

`test/settle-prod-regression.test.ts` runs the maintenance tick's settle sweep against
fixtures captured READ-ONLY from the production state root (`~/.pi/agent/pi-tab-orchestra`),
so a settle-rule regression that only synthetic fixtures miss gets caught. Capture procedure
(only when refreshing the fixture; never write to the production root):

1. **events**: for each `events/<slug>/events.jsonl`, keep entries whose JSON contains one of
   the delivery ids (or a downlink/consume event for one of the target session ids); replace
   each real session id with `sid-<delivery-id-without-dl->`. Store as `events-<slug>.jsonl`.
2. **blobs**: copy the referenced content-addressed bodies from `events/<main-slug>/blobs/`
   into `blobs-<main-slug>/`.
3. **sessions**: for each target session file, keep only message entries containing
   `delivery accept:dl-` (same id generalization). Store as `sessions/<sid>.jsonl`.
4. **proc**: keep `proc/<pid>.json` declarations whose `currentSession` is one of the targets
   (the live tab), `currentSession` generalized the same way. Store as `proc.json`. Capture NO
   `ctl/` snapshots (dead targets genuinely have none; the test rebuilds the live one).

The test asserts the tick face's exact production call shape (options-less `settleStaleAccepted({})`)
— that shape is what two prior "tests green, production does not move" incidents escaped through.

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
| `smoke-17.ts` | 信封结构化（必需字段/缺字段留 —/截断标记）、§6 处置台账（入账→ack 五档→幂等→open item）、§8-4 系统通知入队 |
| `smoke-align.ts` | COMM-ARCH-V2 对齐：接收人列表、懒注入预算折叠、死信口径、`from=user` 作者标记 |
| `smoke-board.ts` | `tab_board` 工具路径 ≡ `/tab-board` 命令路径逐行一致（+ 非空渲染、缺 ownership 必生差异的否定对照） |
| `smoke-board-zones.ts` | 看板三区呈现（活窗区/挂账区/历史折叠）+ 存活核对行口径 |
| `smoke-counts.ts` | 注入面零改写（前缀字节不变、零 `context_edit`）、`turn_end` 边界、⚑ 计数真源 `countsLine` |
| `smoke-delivery.ts` | `agent_settled` → 机械投递全回路（三种 kind + 未分类兜底） |
| `smoke-downlink.ts` | 建窗与投递分离、任务书原样注入、取件恰好一次、队列按会话隔离、下行 TTL 收尾 |
| `smoke-guard20-coexist.ts` | 护栏 20 收窄 × 角色唯一（PM 与同仓活工人共存放行、PM 不放松、工人×工人互斥） |
| `smoke-origin-budget.ts` | origin 回合预算：无配置场地第 3 次长动作出软提醒且不拦截、老配置字段容忍忽略 |
| `smoke-retire.ts` | **退役≠移除**：三个退役面在**运行时注册表**里仍注册、description 即退役口径、`execute` 无投递副作用（体内零投递原语）、`--close` 保留、harvest 撤除、settle 接 |
| `smoke-role-pm.ts` | ROLE-SINGLE-PM 路径 A：同项目活管家时拒开新管家、`go` 切焦零下行 |
| `events-smoke.ts` | 事件日志与旧存储真机对照（`downlink`/`consume` 同 id 同序） |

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

- **Commit messages in English** (2026-12-02 user directive): all commits in this repo use English subject lines and bodies; conversation/reports stay in the user's language.
- Script assertions describe **current product behavior**: product-semantics changes (refactored paths, parsing semantics, field/entry retirement) must update the script assertions in the same commit; guards left broken are "guards that broke themselves".
- Never change product code to make a script pass; report product defects instead of patching them inside the script's commit.
- Isolated fixtures are a hard requirement: `mkdtemp` + `PI_TAB_ORCHESTRA_STATE_ROOT`/ledger dirs pointed at tmp; never write the real `~/.pi/agent/pi-tab-orchestra`.

Full-loop verification relies on real model calls and real usage. Labels, delivery records, breadcrumbs and other state for new sessions live in `~/.pi/agent/pi-tab-orchestra/`; format changes must stay backward-compatible (old tab processes may still be running).

## License

MIT — see [LICENSE](LICENSE).
