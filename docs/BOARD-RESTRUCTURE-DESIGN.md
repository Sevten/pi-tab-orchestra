# 看板结构重构 S0 设计稿（board-restructure 单）

> 作者：T·restructure-s0 工人席（worktree /tmp/wt-restructure，分支 `restructure/s0-design`）。
> 日期：2026-11-30。规格正本：docs/TAB-IDENTITY-AND-CONCURRENCY.md §六；诊断输入：docs/BOARD-ASSEMBLY-DIAGNOSIS.md（T169）。
> 本稿只设计不实施。全部结论基于 origin/main d68ae32 代码实证（行号以该 HEAD 为准）。

---

## 一、类型草案（TS 接口级）

分层：**BoardState（状态层，唯一可变状态所有者）→ BoardModel（模型层，纯计算产物）→ BoardText（呈现层，纯函数）**。
Clock/Env/TmuxAdapter 是 State 的三个注入依赖——领域/模型/呈现层对它们零直接引用。

### 1.1 注入依赖（adapter 三件）

```ts
/** 时间源。领域层禁 Date.now()（I3）；测试打桩点从「模块级后门」变成构造参数。 */
export interface Clock {
	nowMs(): number;
	isoNow(): string; // = new Date(nowMs()).toISOString()，避免两处取时竞态
}

/** 环境读取。领域层禁 process.env（I3）；env 语义键在此集中解析。 */
export interface EnvAdapter {
	get(key: string): string | undefined;
	/** 既有派生：resolveRecentWindowMs / resolveIdlePushMin / resolveUrgeMin /
	 *  resolveBoardTickMs / isUnattended —— S3 全部改走本 adapter（纯函数本体不动）。 */
	recentWindowMs(): number;
	idlePushMin(): number;
	unattended(): boolean;
}

/** tmux 面。领域层禁 execTmux 直调（I3）；State 缓存的是 adapter 的上一拍产物。 */
export interface TmuxAdapter {
	listWindowsAll(): Promise<{ code: number; stdout: string }>; // 现 execTmux(["list-windows","-a","-F",LIST_FORMAT])
	insideTmux(): boolean;
	selfPane(): string | undefined; // process.env.TMUX_PANE 唯一合法读取点
}
```

### 1.2 BoardSnapshot（每 tick 一次原子快照，I1 的载体）

```ts
export interface BoardSnapshot {
	// —— 时钟与环境（I3：唯一带时间的对象）——
	clock: { nowMs: number; now: string; recentWindowMs: number };
	envFlags: { unattended: boolean };

	// —— 账面（保留资产：readBoardLedgerSnapshot 五处同源，S0 不重写，收编为唯一账面源）——
	ledger: LedgerSnapshot; // = readBoardLedgerSnapshot() 产物：strict 台账 + 投影叠加 + 提问超时
	projectionDegraded?: string;
	countingUnavailable?: string;
	unlocatableDeliveries: Array<{ id: string; tab: string; kind: string }>;

	// —— 身份与归属（现 ownershipCtxCache/lastOwnershipModel/livenessCtxCache 三缓存合一，
	//    每拍由 TmuxAdapter 一次 list-windows 装配 buildOwnershipModel，I1 同帧）——
	ownership: {
		available: boolean;            // tmux 失败 → false（保守不误判）
		model: WindowOwnershipModel;   // 存活三件套 + windowIdByLabel + tabIdByLabel + selfWindow
		liveness?: LivenessView;       // 同帧反投影（ownership-facts-reprojection 口径）
		fetchedAtMs: number;
	};
	self: {
		sessionId?: string;            // 现 lastSessionId
		prevSessionId?: string;        // 现 prevOwnSessionId
		windowId?: string;             // 现 ownWindowId（TMUX_PANE 自证）
		selfIds: ReadonlySet<string>;  // 本席判定集（现 assembleRenderInputs 内拼装，收进快照）
		selfIdentityTag?: IdentityTag; // registry 行 identityTagOf 派生（快照内算好，消费层零判定）
		selfRow?: RegistryRow;         // 现势 registry 本席行（现 selfRegRow）
		selfSnapshot?: SnapshotFile;   // 快照自报（现 readSnapshotFile）
		ownSessionId: string;          // 唤醒域 self 排除（现模块级 ownSessionId）
	};

	// —— 异常面（watchdog 五信号现扫；现 computeAnomalyLabels/anomalyWindowContext 两个模块缓存）——
	anomaly: { labels: ReadonlySet<string>; windows?: AnomalyWindowContext };

	// —— 作用域（现 currentWakeScopeRef 回调桥 → State 解析一次入快照）——
	scope?: BoardScope; // kind=pm 时含 homeProject；派生 foreignPmLabelMap 一并算好
	foreignPmLabelMap?: Map<string, string>; // 现 foreignPmSeatLabelMapByRows 派生（快照内派生，呈现层零 registry 读）
}
```

### 1.3 BoardModel（纯计算产物，判变与渲染同源，I2 的载体）

```ts
export interface BoardModel {
	// —— 行集（一次遍历产齐，第二次遍历不存在）——
	rows: TabRecord[];              // prepareBoard 后全量行
	zones: { live: TabRecord[]; debt: TabRecord[]; history: TabRecord[] }; // 现 boardZones
	// —— 计数（判变段、头部行、tab_ledger 三者取同一份）——
	totals: TabCounts;
	countsByLabel: Map<string, TabCounts>; // 现各 renderInputs.counts 下发（自 assembly 单行化）
	// —— 判变段（现 boardChangeSegments 从 records 第二次现算 → 改为 model 字段）——
	changeSegs: BoardChangeSegments;
	// —— 呈现辅助（现 renderBoard 内逐行现算的派生列，一次算好）——
	lines: { countsLine: string; queueLine?: string }; // 头部计数行 + 队列行（B 单预留）
	rowView: Map<string, RowView>; // label → 各列已算好的行视图（五态/相位/异常标/身份列）
	// —— 消费线共用的排除集/门禁输入（现 pushBoard 内散算收拢）——
	wake: {
		fingerprint: string;           // wakeFingerprintOf(model, scope) 纯函数产物
		rowsForWake: ProjectionTab[];  // filterWakeRowsByScope 行集
		blank: boolean;                // live+debt 全空（现 boardZones 现算）
	};
}
```

### 1.4 BoardView 与 BoardText（呈现层，纯函数，I5 的双出口）

```ts
/** 视图形态参数：只描述「怎么看」，不含任何领域数据。全部可缺省（缺省=常规看板，
 *  miss 降级只存在于视图形态类——账面/身份/归属类字段已从 opts 面消灭）。 */
export interface BoardView {
	detail?: boolean; detailKind?: string; debtOnly?: boolean; collapse?: boolean;
	allHistory?: boolean; historyFold?: { shown: number; total: number };
	labelFiltered?: boolean;          // 本席行退出（debtids 单②）
	stewardView?: boolean;
	projectFilter?: string;
	fullLimit?: number;
	// tab_ledger 结构化出口与文本出口共用 model（I5 双出口 diff 恒空的对象基础）：
	structured?: boolean;
}

/** 唯一渲染函数。入参只有 (model, view)：呈现层零取数、零时钟、零 env、零 tmux。 */
export function renderBoardText(model: BoardModel, view: BoardView): string;
/** 同一 model 的结构化出口（tab_ledger）：字段级与 renderBoardText 行集逐字段可对账。 */
export function boardModelToLedgerView(model: BoardModel, view: BoardView): StructuredLedger;
```

### 1.5 BoardState（唯一状态所有者，I4 的载体）

```ts
export class BoardState {
	constructor(deps: { clock: Clock; env: EnvAdapter; tmux: TmuxAdapter; host: HostBridge });
	/** 每 tick 一次：tmux 现刷（同拍一次 list-windows）→ snapshot() → buildBoardModel。
	 *  同一 nowMs 内幂等 memo（三消费线收敛的实现点，I1）。 */
	tick(ctx: { sessionId: string; entries: unknown[]; viewHint?: BoardView }): BoardTick;
	// pushBaseline（现 lastPushedBoardText/lastPushedChangeKey/lastPushedSegs/tailSentThisTurn）
	// wakeBaseline（现 lastWakeFp/needsReanchor + 三个 *Ref 桥）
	// session（现 lastSessionId/prevOwnSessionId/ownWindowId/lastUserInputAt/lastActivityMs）
	// 节流留痕（现 wakeGateTraceLast/gateSuppressLast/gateSuppressCount/gateDebugLast —— const Map 亦是可变态，I4 一并收编）
	// presentedAnomaly（现 export const Map → State 字段 + rebuildPresentedAnomaly 保留）
	// ownership/ttl 缓存（现 ownershipCtxCache/ownershipCtxFetchedAt —— S3 后退化为 tick 内现刷，缓存仅剩异步刷新窗口用）
	// host 桥（现 activePi/sessionRef/ticker/compactRequest/compacting/reanchorRetry —— 生命周期引用，非领域态）
}
```

---

## 二、30 个 let 归宿表

board/board.ts 模块级 `let` 逐个（行号为 d68ae32）。「迁入」= S3 落 BoardState；「派生」= 从其他状态算出，字段退役；「退役」= 直接删除。

| # | let（行号） | 现用途 | 归宿 | 理由 |
|---|---|---|---|---|
| 1 | `ownershipCtxCache` (180) | 归属上下文缓存 | 迁入 BoardState.ownership（S3 后 tick 内现刷，缓存只剩异步窗口职责） | 快照 ownership 字段的数据源 |
| 2 | `selfWindowIndex` (182) | 本席窗序号 | **派生**（= ownershipModel.selfWindow?.index） | 单一真源在 model；独立 let 是同帧性隐患（实例②同类） |
| 3 | `ownershipCtxFetchedAt` (184) | TTL 判据 | 迁入 BoardState.ownership.fetchedAtMs | 与 #1 同生命周期 |
| 4 | `lastOwnershipModel` (256) | 归属模型缓存 | 迁入 BoardState.ownership.model | 快照唯一归属源 |
| 5 | `livenessCtxCache` (259) | 存活反投影缓存 | 迁入 BoardState.ownership.liveness | 与 #4 同帧刷新 |
| 6 | `activePi` (1197) | 扩展 API 引用 | 迁入 BoardState.host | 生命周期引用非领域态；测试经 host 注入替身 |
| 7 | `compactRequest` (1202) | unified 压缩请求桥 | 迁出 board.ts（随 unified-compaction 收编 BoardState.host.compactRequest） | 压缩管线非看板领域 |
| 8 | `compacting` (1203) | 压缩在途标志 | 同 #7（host.compacting） | 同上 |
| 9 | `lastSessionId` (1234) | 当前会话 id | 迁入 BoardState.session.lastSessionId | 身份态 |
| 10 | `lastStates` (1238) | 判变用 counts 基线 | **退役**（S1 双跑确认无活消费后删） | 注释口径判变已走 segs/指纹；grep 现仅 resetWakeGate 复位 + countsStateOf 旧出口，双跑期零 diff 即删 |
| 11 | `lastPushedBoardText` (1247) | 呈现面基线 | 迁入 BoardState.pushBaseline.text | 判变/投递形态判定取数 |
| 12 | `lastPushedChangeKey` (1250) | 行键基线 | 迁入 BoardState.pushBaseline.changeKey | 同上 |
| 13 | `lastPushedSegs` (1255) | 段集基线 | 迁入 BoardState.pushBaseline.segs | wake-gate-source-unify⑤ 真值源 |
| 14 | `tailSentThisTurn` (1257) | 贴尾门铃（回合内） | 迁入 BoardState.pushBaseline.tailSentThisTurn | 回合生命周期，session_start 复位语义保留 |
| 15 | `inboundRevision` (1264) | 旧双轨判变计数 | **退役** | 注释自证「不再参与唤醒判定」；noteInboundEvent 调用点一并删 |
| 16 | `lastStructureKey` (1265) | 旧结构键判变遗留 | **退役**（resetWakeGate 复位点同步删） | 判变已段集化（单②），双跑确认零消费即删 |
| 17 | `dispatchedTab` (1273) | 仅统计/兼容保留 | **退役** | 注释自证唤醒权已按席位判定（idleSeatGate） |
| 18 | `ownSessionId` (1275) | 唤醒域 self 排除 | 迁入 BoardState.self.ownSessionId | 身份态 |
| 19 | `prevOwnSessionId` (1278) | 换会话判定 | 迁入 BoardState.self.prevSessionId | 同上 |
| 20 | `ownWindowId` (1280) | 本席窗 id | 迁入 BoardState.self.windowId | TMUX_PANE 自证，快照 self 字段 |
| 21 | `reanchorRetry` (1286) | 重锚重试回调 | 迁入 BoardState.host.reanchorRetry | 回调桥非领域态 |
| 22 | `lastUserInputAt` (1306) | 席位修复单②输入时刻 | 迁入 BoardState.self.lastUserInputAt | error-pause/seat gate 输入 |
| 23 | `wakeFingerprintOfRef` (1420) | 指纹函数回调桥 | **退役**（改 BoardState 内聚指纹纯函数 + scope 入参） | ref 桥是测试后门+执行顺序耦合；S1 指纹改纯函数 `wakeFingerprintOf(model, scope)` |
| 24 | `currentWakeScopeRef` (1427) | 作用域回调桥 | **退役**（scope 解析进 snapshot） | 同上；snapshot.scope 承载 |
| 25 | `activeAnomalyFingerprintsRef` (1428) | 异常指纹回调桥 | **退役**（anomaly 集入 snapshot） | 同上 |
| 26 | `lastWakeFp` (1449) | 唤醒指纹基线 | 迁入 BoardState.wakeBaseline.fp | 判变基线 |
| 27 | `lastActivityMs` (1622) | idle 判定时间源 | 迁入 BoardState.activity.lastActivityMs（写点经 Clock） | 时间态唯一化（I3） |
| 28 | `sessionRef` (1624) | ticker 用会话操作面 | 迁入 BoardState.host.sessionRef | 弱引用生命周期 |
| 29 | `ticker` (1628) | tick 定时器句柄 | 迁入 BoardState.host.ticker | 生命周期 |
| 30 | `needsReanchor` (1635) | 重锚标记 | 迁入 BoardState.wakeBaseline.needsReanchor | 假唤醒修复单 A 语义原样保留 |

**附加（I4 同样约束的 const 可变容器）**：`wakeGateTraceLast`(1503)、`gateDebugLast`(1510)、`gateSuppressLast`(1577)、`gateSuppressCount`(1578)、`presentedAnomaly`(1979, export const Map)、`anomalyUnread`(560, 函数内但跨 tick 语义)——全部收编 BoardState（节流留痕/呈现记账字段），`resetWakeGate`/`resetWakeAnchorsForTest` 变为 State.reset()，测试后门 `setLivenessViewForTest`/`__bindCompactRequestForTest` 经构造注入替身消灭。

---

## 三、27 个 opts 字段归宿表

renderBoard 第二参（board-render.ts 1048 起，实际字段面 29 个——诊断口径 27 + tab-id 单新增 tabIdByLabel + 退役形参 windowIndexByLabel）：

| 字段 | 分类 | 归宿 | 说明 |
|---|---|---|---|
| now / nowMs | 时间 | **删**（model.clock） | I3：呈现层不接时间 |
| recentWindowMs | 时间/env | **删**（snapshot.clock.recentWindowMs） | env 解析进 EnvAdapter |
| collapse | 视图 | BoardView.collapse | 可选保留 |
| detail / detailKind | 视图 | BoardView | 可选保留 |
| debtOnly | 视图 | BoardView | 可选保留 |
| ownership | 领域 | **删**（model.zones/rowView 已判好） | OwnershipSummary 由 rows 携带 |
| projectionDegraded | 领域（账面态） | **删**（model.lines 警示行） | 必达：model 构造时即有，miss 分支消灭 |
| countingUnavailable | 领域（账面态） | **删**（同上） | 必达字段化是「静默降级病灶」的直接修复 |
| project | 视图 | BoardView.projectFilter | 可选保留 |
| identityOf | 领域（函数字段） | **删**（model.rowView 身份列已算好） | 函数字段退役：身份判定收敛 snapshot.self 派生 |
| stewardView | 视图 | BoardView | 可选保留 |
| unattended | 视图（头部标记） | **删**（model.lines.countsLine 已含） | C 单语义不变 |
| labelFiltered | 视图 | BoardView | 可选保留 |
| anomalyLabels / anomalyWindows | 领域 | **删**（snapshot.anomaly → model.rowView 标记列） | miss=全认 的保守分支随快照必达消灭 |
| selfIds / selfIdentityTag / selfBudget | 领域（身份） | **删**（snapshot.self 派生进 rowView） | 归一单③语义保留，判定点前移 |
| windowIdByLabel | 领域（归属） | **删**（snapshot.ownership.model） | 序号列 model 内算好 |
| tabIdByLabel | 领域（归属） | **删**（同上） | T 号主取数源 |
| windowIndexByLabel | 退役形参 | **删**（S2 直接移除） | 已不消费 |
| ownershipModel | 领域 | **删**（snapshot.ownership.model） | 核对三态在 model 构造期完成，产出 lines.失平行 |
| historyFold | 视图（数据参数） | BoardView.historyFold | 保留（双视角归一单的限量带账） |
| taskbookLookup | 领域（函数字段） | **删**（model 构造期展开提醒行摘要） | 函数注入改 State 构造期 deps.taskbook |
| homeProject | 领域（作用域） | **删**（snapshot.scope） | |
| foreignPmRegistryPath | 领域 | **删**（snapshot.scope 派生） | |
| foreignPmLabelMap | 领域（瘦身判据） | **删**（snapshot.foreignPmLabelMap → model 判定） | 单⑤引用形态语义保留 |

**净效果**：opts 面从 29 个可选字段（3 Map + 2 函数字段 + 12 布尔）收敛为 BoardView 约 9 个纯视图布尔/数据字段；**账面/身份/归属/异常/时间类全部必达化**——「缺省=保守降级」的 miss 分支从领域数据面整体消失（诊断 §二建议 1 的落地形态）。

---

## 四、三消费线收敛：一次 snapshot() + 时序

### 4.1 现状（诊断 #4）

三条线各自 `collectRecords + prepareBoard + assembleRenderInputs + renderBoard`：
① 装配体 `assembleBoard`（1060，MSG_BOARD/命令路径）；② pushBoard 注入线（1774，input 搭便车/idle 唤醒）；③ tab_board 工具线（tools/board.ts 514，经 assembleBoardWithTmux）。三线之间隔 `maybeRefreshOwnership`/缓存刷新——同一 tick 内可读三个时刻的世界。

### 4.2 收敛方案

```
BoardState.tick({ sessionId, entries }):
  ① tmux 现刷：一次 TmuxAdapter.listWindowsAll() → buildOwnershipModel → liveness（同帧）
  ② snapshot(nowMs)   —— 账面 readBoardLedgerSnapshot + 身份 + 异常 + scope，一次装满
  ③ buildBoardModel(snapshot, entries) —— 行集/分区/计数/判变段/指纹一次算完
  ④ memo：同一 nowMs 内重复 tick() 返回同一 BoardTick（I1 机械保证）
三条消费线全部改为：
  ① assembleBoard → tick().model.render(基础 view)
  ② pushBoard     → tick().model（判变取 model.changeSegs；投递取 render(view)）
  ③ tab_board     → tick().model.render(工具 view) / boardModelToLedgerView（结构化出口）
```

差异参数（rowsOverride / historyFold / debtOnly 等）是 **view 层对同一 model 的再投影**：`boundHistoryRows` 等限量逻辑保留，但作用于 model.rows 的引用切片，不再回 collectRecords 重取。tab_board 的 label/kind 过滤同理。

### 4.3 时序与锚定语义

- tick 唯一入口：ticker 定时、input 搭便车、tab_board 工具、pushBoard idle 都调 `state.tick()`；同 tickMs memo 命中 → **零重复取数零重复渲染**。
- 锚定（anchorWakeBaseline / tab_board 渲染成功锚点②）：改为 `state.anchorBaseline(model)`——基线推进消费的是**刚呈现的那份 model.changeSegs/fingerprint**，与呈现同帧（T169 实例④ 的根治形态；degraded 不锚定语义保留）。
- 现刷归属 fire-and-forget 竞态（T169 实例②）结构性消灭：tick ①是 await 现刷（同帧），不再有「渲染先于归属落地」窗口；首次 tick 前的 spawn 补缺逻辑（TMUX_PANE 回填）收进 snapshot.self 装配。
- 回合生命周期复位（session_start/tree-switch）：State.reset(preserveBaseline?) 单点。

---

## 五、S1-S4 逐阶段计划

### S1 建模型层（双跑对比，旧路径不动）

任务：`domain/board/model.ts` 落 `buildBoardModel` + `renderBoardText` 纯函数；`wakeFingerprintOf` 改纯函数；fuzz 测试（同 records/snapshot 输入，model.render(view) vs 旧 renderBoard(records, opts) 逐字符 diff 恒空；boardChangeKey 旧出口 vs model.changeSegs hash 恒等）。
验收：`timeout 300 npm test` 全绿 + 新增 fuzz 套件（≥3 组真实 records 形态 × 4 种 view）恒空；生产仍走旧路径（零切换）。
回退：删新文件即回原状（零侵入）。
工作量：~1 天（渲染语义搬运是大头，行视图派生列迁移最易错）。

### S2 切消费线

任务：三消费线改走 `state.tick()`；旧 assembleBoard/renderBoard-opts 路径退役（renderBoard 签名收敛为 (model, view)；tab_ledger 切 boardModelToLedgerView）；anchor 切 model 同帧基线。
验收：全量测试绿；T169 判据①-⑤回归锁全过；grep `collectRecords(` 调用点仅剩 State.tick 一处；grep `renderBoard(records` 为零。
回退：revert 单个 commit 序列（三线各自独立 commit：装配体→pushBoard→tab_board，逐线可独立回退）。
工作量：~1 天。

### S3 状态收拢

任务：30 let + 5 个 const 容器迁 BoardState；Clock/Env/TmuxAdapter 注入（领域层 grep 断言）；ref 桥三件/测试后门函数退役；`resetWakeGate` → State.reset。
验收：`grep -n '^let ' board/board.ts` 仅剩 0 处（State 内部字段不计）；I3 grep 断言测试常驻（board.ts + domain/board/*.ts 零 `Date.now()`/`process.env`/`execTmux`）；watchdog 五信号回归锁全绿。
回退：State 迁移按域分 5 个 commit（ownership/session/pushBaseline/wake/节流留痕），单域可独立 revert。
工作量：~1.5 天（节流留痕与 presentedAnomaly 重建语义需逐一保真）。

### S4 清尾

任务：I1-I5 grep/结构断言常驻测试；CHANGELOG 条目（见 §六有意行为变化）；ARCHITECTURE.md 看板子系统现状重写；BOARD-ASSEMBLY-DIAGNOSIS.md 建议后续单 1/2/3 标记消化。
验收：`timeout 120 npx tsc --noEmit` + 全量绿；docs 三处同步（本仓文档纪律：拍板落地同一单内更新现状）。
回退：文档 commit 独立。
工作量：~0.5 天。

总工作量 ~4 天（估算 2-3 小时为 S0 本身，已交付）。

---

## 六、风险清单

| 风险 | 缓解 |
|---|---|
| **双跑等价性**：新 model 与旧路径输出不一致（列宽/排序/折叠次序） | S1 fuzz diff 恒空为硬判据；diff 非空的字段级差异逐条裁决（改新还是改旧要写进 CHANGELOG），禁止「看似等价」放行 |
| **新旧共存窗口**：S1-S2 期间两套渲染并存，若有人往旧 opts 面加字段，S2 切换即漏 | 规则：S1 起 renderBoard opts 冻结（新增字段禁止，review 红线）；fuzz 测试同时锁旧出口行为 |
| **异步现刷改 await 的延迟**：tick ①tmux 现刷从 fire-and-forget 变 await，ticker 频率下阻塞 tick | 保留 TTL 缓存（ownershipCtxFetchedAt 语义），仅缓存过期时现刷；list-windows 一次调用（现状已同帧复用） |
| **tick memo 的时钟精度**：同 ms 幂等依赖 Clock 注入；打桩时钟回拨会复现旧帧 | memo 键加 entries 长度/版本号；测试专用 Clock 单调断言 |
| **有意行为变化（进 CHANGELOG）**：① 判变/呈现同帧后，「缓存未刷新导致的首拍缺行」形态消失（T169 实例②不再复现——这既是修复也是行为变化）；② opts 必达化后，原来静默降级的调用点（若有未列消费面）改为显式报错；③ lastStates/lastStructureKey/inboundRevision/dispatchedTab 退役，对应 reset 行为消失 | CHANGELOG「Breaking/行为变化」节逐条列；S2 验收含 grep 全消费面清单核对 |
| **worktree/长期宿主**：pi-web-sessiond ESM 缓存——升级后旧会话进程仍跑旧代码 | 部署节奏：S2 合入后需重启 sessiond（code/README「长期宿主」条） |
| **I5 双出口漂移**：tab_ledger 结构化出口与文本出口独立演化 | boardModelToLedgerView 与 renderBoardText 消费同一 model；fuzz 加「结构化行集 ↔ 文本行数逐行可对账」断言 |

**I1-I5 保证机制逐条**：
- **I1**（同 tick 同快照）：唯一入口 `state.tick()` + 同 tickMs memo；机械验证 = grep 断言「collectRecords/readBoardLedgerSnapshot 调用点仅 BoardState 一处」（S2/S4 常驻测试）。
- **I2**（判变与渲染同 model）：boardChangeSegments 从独立函数降级为 model.changeSegs 字段；旧函数 S2 删；结构验证 = boardChangeKey 旧出口 grep 零残留 + fuzz hash 恒等。
- **I3**（零直读）：grep 断言测试常驻（board.ts、domain/board/**：`\bDate\.now\(|process\.env|execTmux\(` 零命中；State/infra 层白名单文件除外）。
- **I4**（零顶层 let）：`grep -n '^let ' board/board.ts` 计数为零的断言测试 + State 外 grep `^const \w+ = new Map` 容器断言。
- **I5**（双出口恒空）：fuzz 套件常驻（S1 引入，S4 锁死进 CI）；哨兵 = 任何 model↔render 不一致直接红。

---

## 七、worker 规模适配（上限 32）

| 校验点 | 现状 | 32 并发下的动作/判据 |
|---|---|---|
| 看板行数/渲染高度 | 活窗行无上限折叠 | S2 验收加 32 行样板渲染快照测试（列宽/截断不炸）；历史折叠 `boundHistoryRows` 对 history 区已限量，活窗区 32 行如实呈现 |
| 判变/指纹成本 | per-label 遍历 O(n) | O(32) 无虞；S1 fuzz 样板直接用 32 行形态 |
| watchdog 五信号 | 阈值 per-tab（resolveThresholds），Map 按 label 键控 | 无规模瓶颈；校验点：turn-hung 扫描 32 活窗一轮 < tick 周期（e2e 观测） |
| adopt 单拍上限 | ADOPT_MAX_PER_TICK=3 分拍 | 32 窗认领需 11 拍；维持不变（分拍落账是事故防线，不为规模调大），看板可显「认领排队中」 |
| spawn 容量判定 | MAX_TABS=32（tools/spawn.ts 54） | 测试断言全部走注入 maxTabs 参数（5/8），**无产品耦合断言**——「测试断言随 32 更新」无对象（见 §八） |
| 席位门禁/并发纪律 | workerSpawnBlockers 同项目活席全列 | 32 行遍历成本可忽略；语义不变 |
| tab_board full 限量 | BOARD_FULL_LIMIT 默认/cap | 校验点：cap ≥ 32 时活窗+欠账行不被限量截断（活窗行不过滤，现状语义已保证；S2 加回归锁） |
| 节流留痕 Map | wakeGateTraceLast 等 per-key | 32 键量级无虞；S3 迁 State 时顺带加 TTY 无关的条目上限（防长期驻留泄漏，现为无界 Map——32 并发下 32×键种仍小，列为低风险） |

---

## 八、附带小任务结论：maxTabs 失败测试未复现

main d68ae32（上限 8→32）后台全量测试「2 例失败」在本席两轮复跑（worktree 与主仓各一轮，1346 条）均**未复现，全绿**。排查结果：
- `MAX_TABS = Number(process.env.PI_PPS_TAB_LIMIT ?? "32")`（tools/spawn.ts 54）——产品侧无硬编码 8 残留。
- 全部 maxTabs 测试断言（test/dispatch、guard20、label-collision 等 ~10 处）均为**注入参数**（5/8），不读产品缺省值——不存在「断言旧缺省 8」的过期测试。
- worktree 环境唯一失败 = `self-check`（断言 ownExtensionDir 为 code/，worktree 目录下必然失败），为环境性预存，与 d68ae32 无关。

推断：后台失败大概率是后台跑测试时与主仓测试进程并发导致的 tmp 状态串扰（PI_PPS_EVENTS_PROJECT 同值双进程），或跑的是更早 commit。产品代码与测试均未改。如再次出现，请留存失败输出再派单。

---

commit 计划：本稿 + （无测试改动）→ `restructure/s0: 看板结构重构设计稿` → fetch && rebase origin/main → push 分支。
