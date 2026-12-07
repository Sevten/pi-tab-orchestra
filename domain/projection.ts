/**
 * projection — 读侧投影（BOARD-EVENTS-UNIFY.md §12 P2，§5 拍板）。
 *
 * 单一事实来源：TabView / DebtView 全部由事件日志 fold 得出，看板与
 * tab_ledger 切到投影读；旧 registry/ledger 本期保留为对照与回退（P3 退役）。
 *
 * 纪律（红线）：
 * - 渲染路径永不读 blob 正文——本模块只用事件元数据（§11-2）；
 * - 事件日志不可用 → degraded（保守降级：调用方回退旧读或明确报不可用，
 *   不虚计任何计数）；
 * - ack 蕴含 consume（§3.3 拍板）：ack 事件即上行投递终态，不要求 consume。
 *
 * 看板五态（§5，判定互斥取最高优先，序 = 在跑 > 待答 > 异常 > 挂账 > 已结束）：
 *   在跑  = 存活核对通过（窗口持有/活跃快照；由调用方注入 liveness）
 *   已结束 = 有回执且已处置（或 exit/close 终态），且无任何未决
 *   待答  = kind:提问 的投递未 ack
 *   异常  = watchdog 信号未标注 / error streak / 单命令超时（调用方注入异常集）
 *   挂账  = 处置=有欠账/需追问，或回执超 24h 未处置
 */
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readEvents, resolveEventsRoot, type TabEvent } from "../core/events.ts";
import { projectKey } from "./project-key.ts";
import { identityKeyOf } from "./identity-key.ts";
export type { TabEvent };

/* ------------------------------------------------------------------ */
/* 投影形状                                                            */
/* ------------------------------------------------------------------ */

export type BoardFiveState = "在跑" | "已结束" | "待答" | "异常" | "挂账";

/** DebtView 一条：一笔未决（未答/未处置/欠账/追问）。 */
export interface DebtItem {
	deliveryId: string;
	tab: string;
	kind: string;
	settledAt: string;
	debtType: "question-unanswered" | "receipt-unhandled" | "disposition-debt" | "disposition-followup";
}

/** TabView 一个 tab 的折叠状态（事件元数据，无正文）。 */
export interface ProjectionTab {
	tab: string;
	sessionId?: string;
	phase: "running" | "exited" | "closed" | "dead-inferred";
	/** 未 ack 的 deliver，按 deliveryId 记（ack 蕴含 consume）。summary = 机械摘要（正文首非空行≤40字，emit 时生成）。 */
	unacked: Map<string, { id: string; kind: string; settledAt: string; summary?: string; manual?: boolean }>;
	/** 最近一次 tab 级查看时刻（无 deliveryId 的 read 事件，销异常/退场类未读）。 */
	lastReadAt?: string;
	/** 最近一次终态（exit/close/tombstone/reconcile 终态）时刻：退场未读按「退场晚于查看」判定。 */
	lastExitAt?: string;
	/** 最近一次人工干预（steer/abort）时刻：watchdog 催办解除判据之一。 */
	lastInterventionAt?: string;
	/** Acked turn ids (pull-mode leg B): ack marks bound to sessionFile turn ids. */
	ackedTurns: Set<string>;
	/** T-number from tab-id assign events (exited rows keep their number). */
	tabId?: string;
	/** 最近一次 ack 的处置档位（per deliveryId 取最新）。 */
	lastDisposition: Map<string, string>;
	/** 处置档位落档时刻（per deliveryId 取最新 ack 事件时间；催办解除判据用）。 */
	lastDispositionAt: Map<string, string>;
	/** 死信作废的 deliveryId 集（§8 void：默认视图隐藏，记录仍在）。 */
	voidedIds: Set<string>;
	/** P3b 承诺清单：任务一句话（spawn 提取写入；adopt/reopen 继承；fold 取首个非空，不可原地改写）。 */
	goal?: string;
	/** 契约标记（拍板⑥）：派遣流 spawn 的 originSessionId=派遣归属会话 id；在身 ⇒ open 契约。 */
	originSessionId?: string;
	/** 归属项目（origin-retire 单）：spawn/deliver 事件的 project 字段 fold（首个非空）——
	 *  唤醒指纹/归属判定的第二来源（registry 反查缺行时的兜底）。 */
	project?: string;
	/** P3b 承诺清单：首个生命周期事件时间（spawn/adopt/reopen at；「已等时长」取数）。 */
	startedAt?: string;
	deliverCount: number;
	ackCount: number;
	downlinkCount: number;
	consumeCount: number;
	/** §15 出 N 口径修正（2026-11-11）：未消费下行数——downlink/consume 按 downlinkId
	 *  配对后的净余（非数量差），按 targetSessionId 归属到收方 tab 行（事件 tab 字段是
	 *  发方 label）。见 BOARD-EVENTS-UNIFY §5。 */
	outstandingDownlink: number;
}

export interface Projection {
	tabs: Map<string, ProjectionTab>;
	debts: DebtItem[];
	degraded: false;
}

/** 事件 fold 的终态集合（P3a：读路径收敛——终态由 exit/close/reconcile fold）。 */
export const TERMINAL_PHASES: ReadonlySet<string> = new Set(["exited", "closed", "dead-inferred"]);

/**
 * 自产回执排除集（2026-11-22 自产 deliver 噪音单）：本会话会话的 deliver 事件不建
 * unacked（不生成待处置债）。判据收敛在单一 resolver：本会话 = selfTabRecordBySession
 * 命中的 registry 行（或本进程自身会话 id）。无 id = 空集（不排除）。
 */
export function selfDeliverSessionIds(sessionId: string | undefined): Set<string> {
	return new Set(sessionId ? [sessionId] : []);
}

/**
 * 按 sessionId 精确取投影行（2026-11-16 标签碰撞修复的读侧配套）：行键已改为
 * sessionId ?? label，本 helper 是展示/叠加层的唯一取行入口——有 sessionId 走精
 * 确匹配；只有 label 时在同名行中优先非终态（在跑），否则取 startedAt 最新的行，
 * 避免同 label 旧已退行盖住新在跑行。
 */
export function projectionRowFor(
	proj: Projection | undefined,
	ref: { label: string; sessionId?: string | null },
	/** identity-key-unify 单（2026-12-05）：sessionId → registry 现势 label 映射。
	 *  在场且行 sessionId 命中时，行 tab 显示名归一为 registry 现势名（症状①：
	 *  同 sessionId 旧窗名与新 label 双名分行——行键已同，显示名归一后 join 同名）。
	 *  缺省 = 不改写（纯函数，行为同旧版）。 */
	labelBySession?: ReadonlyMap<string, string>,
): ProjectionTab | undefined {
	if (!proj) return undefined;
	if (ref.sessionId) {
		const t = proj.tabs.get(ref.sessionId);
		if (t) {
			const latest = labelBySession?.get(ref.sessionId);
			if (latest && t.tab !== latest) t.tab = latest;
			return t;
		}
	}
	let best: ProjectionTab | undefined;
	for (const t of proj.tabs.values()) {
		if (t.tab !== ref.label) continue;
		if (!best) {
			best = t;
			continue;
		}
		const bestTerminal = TERMINAL_PHASES.has(best.phase);
		const tTerminal = TERMINAL_PHASES.has(t.phase);
		if (bestTerminal && !tTerminal) best = t;
		else if (bestTerminal === tTerminal && (t.startedAt ?? "") > (best.startedAt ?? "")) best = t;
	}
	return best;
}

/**
 * 已释放（交付/自退/关闭）的 tab label 集（P3a：registry.releasedAt 退役后，
 * 护栏 20 / watchdog 的「已交付不再计持有」改由事件 fold 判定）。语义与原
 * releasedAt 写入点对齐：收到回执（deliver）或自退/关闭（exit/close/终态
 * reconcile）即释放。 */
export function releasedLabels(proj: Projection): Set<string> {
	const out = new Set<string>();
	for (const t of proj.tabs.values()) {
		if (t.deliverCount > 0 || TERMINAL_PHASES.has(t.phase)) out.add(t.tab);
	}
	return out;
}

/**
 * P3b 承诺清单：adopt/reopen 从原会话继承 goal——读全部项目事件日志，
 * 取该 sessionId 最后一个非空 goal（事件层持久化字段；读不到留空，不猜）。
 */
export function inheritGoal(sessionId: string, stateRoot?: string): string {
	if (!sessionId) return "";
	try {
		const root = join(resolveEventsRoot(undefined, stateRoot), "..");
		if (!existsSync(root)) return "";
		let best = "";
		for (const slug of readdirSync(root).filter((n) => !n.startsWith("."))) {
			const dir = join(root, slug);
			try {
				if (!statSync(dir).isDirectory()) continue;
			} catch {
				continue;
			}
			for (const e of readEvents(dir)) {
				if (e.sessionId !== sessionId) continue;
				const g = e["goal"];
				if (typeof g === "string" && g.trim()) best = g.trim();
			}
		}
		return best;
	} catch {
		return "";
	}
}

/** 事件日志不可用：保守降级（调用方回退旧读，不虚计）。 */
export interface DegradedProjection {
	degraded: true;
	reason: string;
}

export type ProjectionResult = Projection | DegradedProjection;

/* ------------------------------------------------------------------ */
/* fold（纯函数：事件流 → 投影）                                        */
/* ------------------------------------------------------------------ */

export const RECEIPT_STALE_MS_DEFAULT = 24 * 3600 * 1000;

export interface FoldOptions {
	now?: number;
	/** 回执未处置超时（挂账判据），默认 24h。 */
	receiptStaleMs?: number;
	/** 自产回执排除（2026-11-22 自产 deliver 噪音单）：这些 sessionId 的 deliver
	 *  事件照 fold 进 deliverCount（历史可追溯），但不建 unacked——本会话自己回给自己的
	 *  投递不生成待处置债（见 projection.test.ts「自产回执不生成 unacked」）。 */
	excludeDeliverSessionIds?: ReadonlySet<string>;
	/** 本会话会话 id（假唤醒修复单 C，2026-11-28）：ack/void 的操作面归属判据——
	 *  事件 origin === 本会话（或 projectKey(事件项目) === projectKey(本会话 cwd)）的
	 *  处置类事件照 fold（账面可追溯），但不翻转 dN 观察面（unacked/lastDisposition/
	 *  voidedIds 保持投影前态），指纹层据此不把「PM 自己清账」当世界变化。
	/** 本会话项目（projectKey 归一比较；ack/void 写点不带 origin 时的回退判据）。 */
	selfProject?: string;
	/** 未提供 = 全量 fold（旧口径，不豁免）。 */
	selfOrigin?: string;
}

/**
 * identity-key-unify 单（2026-12-05）：fold 行构造与归并辅助（自 ensure 抽出，
 * 供同身份双名归并复用）。createTabRow 建空行；mergeTabRow 把 legacy 行全字段
 * 并入主键行后从 tabs 删除（dropKey = legacy 行原键；undefined = 调用方自删）。
 */
function createTabRow(
	tabs: Map<string, ProjectionTab>,
	key: string,
	e: TabEvent,
): ProjectionTab {
	const t: ProjectionTab = {
		tab: e.tab ?? "_",
		...(e.sessionId ? { sessionId: e.sessionId } : {}),
		phase: "running",
		unacked: new Map(),
		ackedTurns: new Set(),
		lastDisposition: new Map(),
		lastDispositionAt: new Map(),
		voidedIds: new Set(),
		deliverCount: 0,
		ackCount: 0,
		downlinkCount: 0,
		consumeCount: 0,
		outstandingDownlink: 0,
	};
	tabs.set(key, t);
	return t;
}

function mergeTabRow(
	t: ProjectionTab,
	legacy: ProjectionTab,
	tabs: Map<string, ProjectionTab>,
	dropKey: string | undefined,
	/** Caller-provided fresh-name anchor (merge-key stamp): the event's tab
	 *  name, so legacy rows merged under a newer identity adopt the current
	 *  label (PM-view duplicate/stale row single, 2026-12-08: same identity
	 *  across a rotated label renders once under the CURRENT name, not the
	 *  days-old stale one). Undefined = keep t's existing name. */
	freshTab?: string,
): void {
	for (const [id, u] of legacy.unacked) if (!t.unacked.has(id)) t.unacked.set(id, u);
	for (const id of legacy.ackedTurns) t.ackedTurns.add(id);
	for (const [id, d] of legacy.lastDisposition) if (!t.lastDisposition.has(id)) t.lastDisposition.set(id, d);
	for (const [id, at] of legacy.lastDispositionAt) if (!t.lastDispositionAt.has(id)) t.lastDispositionAt.set(id, at);
	for (const id of legacy.voidedIds) t.voidedIds.add(id);
	t.deliverCount += legacy.deliverCount;
	t.ackCount += legacy.ackCount;
	t.downlinkCount += legacy.downlinkCount;
	t.consumeCount += legacy.consumeCount;
	t.outstandingDownlink += legacy.outstandingDownlink;
	if (legacy.phase !== "running") {
		t.phase = legacy.phase;
		if (legacy.lastExitAt) t.lastExitAt = legacy.lastExitAt;
	}
	if (legacy.lastReadAt && (!t.lastReadAt || legacy.lastReadAt > t.lastReadAt)) t.lastReadAt = legacy.lastReadAt;
	if (legacy.startedAt && (!t.startedAt || legacy.startedAt < t.startedAt)) t.startedAt = legacy.startedAt;
	// Display label refresh (duplicate/stale single, 2026-12-08): the fold's
	// first-created key carries the OLDEST label of the identity; each merge
	// stamps the incoming event's name so the row renders under the current
	// (latest) label — the label is a subordinate display attribute, never an
	// identity key (identity-key-unify principle unchanged).
	if (freshTab && freshTab !== t.tab) t.tab = freshTab;
	if (legacy.goal && !t.goal) t.goal = legacy.goal;
	if (legacy.tabId && !t.tabId) t.tabId = legacy.tabId;
	if (legacy.lastInterventionAt && (!t.lastInterventionAt || legacy.lastInterventionAt > t.lastInterventionAt)) t.lastInterventionAt = legacy.lastInterventionAt;
	if (dropKey !== undefined && tabs.get(dropKey) === legacy) tabs.delete(dropKey);
}

export function foldProjection(events: TabEvent[], opts: FoldOptions = {}): Projection {
	const now = opts.now ?? Date.now();
	// 自伤豁免归属判据（假唤醒修复单 C）：局部量，fold 循环内逐事件判定。
	const selfOrigin = opts.selfOrigin;
	const selfProject = opts.selfProject;
	const staleMs = opts.receiptStaleMs ?? RECEIPT_STALE_MS_DEFAULT;
	// 2026-11-16 标签碰撞修复：行键从 label 改为 sessionId（缺失退回 label 兼容旧事件）。
	// 同 label 两代 tab（回落标签碰撞实测）此前折进同一行，旧窗 Outcome/串到新单。
	// identity-key-unify 单（2026-12-05）：键归一正本 = identityKeyOf（sessionId → tab
	// → label 三层回落），fold 不再手写三层链；语义逐字不变，单一出处防漂移。
	const keyOf = (e: TabEvent) => identityKeyOf({ sessionId: e.sessionId, tab: e.tab });
	const tabs = new Map<string, ProjectionTab>();
	// 出 N 口径（2026-11-11 修正）：sessionId → 行键（由生命周期事件建立；downlink/consume
	// 事件的 sessionId 是收方 tab、tab 字段是发方 label，不得据此建映射）。
	const sessionRow = new Map<string, string>();
	// downlinkId → 行键：consume 按 id 配对销账（数量差口径的缺陷即在此——consume 事件
	// 可能落在另一项目日志，数量差永远失配）。
	const pendingDown = new Map<string, string>();
	// identity-key-unify 单：sessionId → 该会话事件出现过的 tab 名集（同身份双名
	// 归并判据；旧名行无 sessionId 时凭名集归并进主键行）。
	const namesBySession = new Map<string, Set<string>>();
	const ensure = (e: TabEvent): ProjectionTab => {
		// identity-key-unify 单（2026-12-05）：行归属 = identityKey（sessionId 主键）。
		// 无 sessionId 事件（旧格式/离线 ack/system）：附着到同 tab 名唯一现存行，
		// 否则同 tab 名唯一 sessionId 行（symptom ①：old-name events attach to the
		// sessionId row of the same identity instead of opening a second name row）。
		let k = keyOf(e);
		if (!e.sessionId && e.tab) {
			const matches = [...tabs.values()].filter((t) => t.tab === e.tab);
			if (matches.length === 1) k = matches[0].sessionId ?? matches[0].tab;
		}
		let t = tabs.get(k);
		if (!t) t = createTabRow(tabs, k, e);
		// Display label refresh (duplicate/stale single, 2026-12-08): a later
		// event of the SAME identity carrying a NEW tab name stamps the row's
		// display name (label is a subordinate attribute, never an identity
		// key) — the row renders under the current label, not the stale one.
		if (e.tab && e.tab !== t.tab && (e.sessionId ? e.sessionId === t.sessionId : false)) t.tab = e.tab;
		if (e.sessionId) {
			t.sessionId = e.sessionId;
			// identity-key-unify 单：同身份双名归并（重放确定性：序无关）——本行 sessionId
			// 在身时，把（a）其他 sessionId 相同的行（同身份跨 tab 名双行）、（b）tab 名
			// ∈ 本会话曾用名集（namesBySession）的无主行，全部并入主键行后删除。
			const names = namesBySession.get(e.sessionId) ?? new Set<string>();
			if (e.tab) names.add(e.tab);
			const merges: ProjectionTab[] = [];
			const dropKeys: (string | undefined)[] = [];
			for (const [key, other] of tabs) {
				if (key === k || other === t) continue;
				const sameSid = other.sessionId === e.sessionId;
				const namelessAlias = !other.sessionId && other.tab !== undefined && names.has(other.tab);
				if (sameSid || namelessAlias) {
					merges.push(other);
					dropKeys.push(key);
				}
			}
			merges.forEach((legacy, i) => mergeTabRow(t, legacy, tabs, dropKeys[i], e.tab));
		}
		// identity-key-unify 单：本事件 tab 名记入其身份名集——有 sid 直记；无 sid
		// 事件先记到 tab 键下（sessionRow 确立后由 sid 事件的归并段收敛）。
		if (e.tab) {
			const names = namesBySession.get(e.sessionId ?? e.tab) ?? new Set<string>();
			if (!e.sessionId) {
				// 无 sid：不臆断归属，只记 tab 自键（不污染他会话名集）。
				namesBySession.set(e.tab, names);
			} else {
				names.add(e.tab);
				namesBySession.set(e.sessionId, names);
			}
		}
		return t;
	};
	for (const e of events) {
		// 簿记事件不建行（单 10）：wake-suppressed/wake-gate/urgent-wake 无 tab 语义，若走 ensure
		// 会造出幽灵「_」running 行，污染 deliveryGeneration/结构指纹（实测：P2 门禁
		// 用例被锚定留痕的自事件毒化，ack 误唤醒）。
		if (e.type === "wake-suppressed" || e.type === "wake-gate" || e.type === "urgent-wake") continue;
		if (e.type === "downlink" || e.type === "consume" || e.type === "revoke") {
			// 出 N 口径：下行事件只计入收方 sessionId 有生命周期登记（spawn/adopt/reopen
			// 等先于下行落盘）的 tab 行。无登记的下行不建行、不计数（实测：e2e 造数
			// 561+ 条假下行曾借发方 label 兜底折入真实 origin 行，虚增出 N 至数百；
			// 派遣流 spawn 先于 downlink 落盘，正常下行必有登记，无登记 = 噪声）。
			if (!e.sessionId || !sessionRow.has(e.sessionId)) continue;
			const row = sessionRow.get(e.sessionId)!;
			let rt = tabs.get(row);
			if (!rt) {
				rt = {
					tab: row,
					...(e.sessionId ? { sessionId: e.sessionId } : {}),
					phase: "running",
					unacked: new Map(),
					ackedTurns: new Set(),
					lastDisposition: new Map(),
					lastDispositionAt: new Map(),
					voidedIds: new Set(),
					deliverCount: 0,
					ackCount: 0,
					downlinkCount: 0,
					consumeCount: 0,
					outstandingDownlink: 0,
				};
				tabs.set(row, rt);
			}
			if (e.sessionId && e.sessionId !== row) rt.sessionId = e.sessionId;
			if (e.type === "downlink") {
				rt.downlinkCount++;
				rt.outstandingDownlink++;
				pendingDown.set((e["downlinkId"] as string) ?? e.id, row);
			} else if (e.type === "revoke") {
				// dispatch-revoke 单（2026-11-24）：未消费作废——队列条目已物理移除，
				// 收方永远消费不到，按配对销账（worker 零感知，consume 不再来）。
				const rid = (e["downlinkId"] as string) ?? "";
				if (rid && pendingDown.has(rid)) {
					pendingDown.delete(rid);
					if (rt.outstandingDownlink > 0) rt.outstandingDownlink--;
				}
			} else {
				// consume：按 id 配对销账；ack 蕴含 consume 的进 N 不在此处理
				rt.consumeCount++;
				const mid = (e["messageId"] as string) ?? "";
				if (mid) {
					pendingDown.delete(mid);
					if (rt.outstandingDownlink > 0) rt.outstandingDownlink--;
				}
			}
			continue;
		}
		if (e.sessionId) sessionRow.set(e.sessionId, keyOf(e));
		const t = ensure(e);
		switch (e.type) {
			case "exit":
				t.phase = "exited";
				t.lastExitAt = e.at;
				break;
			case "close": {
				t.phase = "closed";
				t.lastExitAt = e.at;
				// 关闭即视为已读（2026-11-12 拍板）：close 是 origin 的显式处置动作——
				// 关闭前该 tab 的未读（未销读投递 + 退场未读）视为已被看过，否则已关
				// tab 的未读永远消不掉（不可拉取销读的幽灵账）。只动未读层：unacked
				// 不清（待处置 N 保留）、明细仍可查（事件与台账记录都在）；tab 自退
				// (exit) 与 dead-inferred 不在此列——origin 可能不在场，退场未读保留。
				const closePrevRead = t.lastReadAt;
				if (!closePrevRead || e.at > closePrevRead) t.lastReadAt = e.at;
				break;
			}
			case "deliver": {
				t.deliverCount++;
				// origin-retire 单：事件面归属 project fold（首个非空）
				if (!t.project && typeof e.project === "string" && e.project) t.project = e.project;
				// 契约血缘标记（假唤醒修复单 C，2026-11-28）：deliver 事件 originSessionId
				// = 派遣归属会话 id（tab 侧 writeDeliverEvent 写入血统 origin；旧事件无此
				// 字段则行 origin 与交付面契约判定同源回退 spawn 行值）。fold 取首个非空。
				if (!t.originSessionId && typeof e["originSessionId"] === "string" && (e["originSessionId"] as string).trim()) {
					t.originSessionId = (e["originSessionId"] as string).trim();
				}
				const id = (e["deliveryId"] as string) ?? e.id;
				// 自产回执免记（2026-11-22 单）：本会话自己经投递管线回写自己的 deliver 不建
				// unacked（事件照 fold，deliverCount/历史照记，只是不生成待处置债）。
				if (opts.excludeDeliverSessionIds?.has(e.sessionId ?? "")) break;
				t.unacked.set(id, {
					id,
					kind: (e["kind"] as string) ?? "结论",
					settledAt: (e["settledAt"] as string) ?? e.at,
					// 机械摘要（v2 · S3）：看板行呈现，正文不推送
					...((e["summary"] as string | undefined) ? { summary: e["summary"] as string } : {}),
					// 件三（board-ledger-unify）：真人输入驱动的投递 → manual，计数面排除
					...(e["manual"] === true ? { manual: true } : {}),
				});
				break;
			}
			case "tab-id":
				if (typeof e["tabId"] === "string" && e["tabId"]) t.tabId = e["tabId"];
				break;
			case "ack": {
				// Pull-mode leg B: ack marks are bound to turn ids (session file).
				if (typeof e["turnId"] === "string" && e["turnId"]) t.ackedTurns.add(e["turnId"]);
				// ack 蕴含 consume：一条 ack 即该投递的终态（board-ledger-single-read 单
				// 2026-11-30：账面态 lastDisposition/unacked 读法无关，本会话 ack 照 fold；
				// ackCount 计数豁免见下方 bySelf 块）。
				const id = (e["deliveryId"] as string) ?? "";
				{
					const evOrigin = typeof e["originSessionId"] === "string" ? (e["originSessionId"] as string) : undefined;
					const evProject = typeof e.project === "string" ? e.project : undefined;
					const bySelf = selfOrigin
						? (evOrigin ? evOrigin === selfOrigin : Boolean(selfProject && evProject && projectKey(evProject) === projectKey(selfProject)))
						: false;
					// board-ledger-single-read 单（2026-11-30）根治：豁免收窄为**只豁免 ackCount
					// 计数**，lastDisposition/unacked 账面态照 fold——旧实现（修复单 C）连账面
					// 一起豁免，本会话 ack 后 selfOrigin fold 把投递留在 unacked（台账 overlay
					// 保持待处置），而 full fold（watchdog/tab_ledger/无参读）会落已交付并
					// 写快照——同一账面在两种读法/快照命中与否间摆动（18:36 实证：已退行
					// 待处置 1↔0 反复翻转→判变→无新事项唤醒）。账面态必须读法无关；
					// 「我清了自己的账」的指纹稳定由 anchor 同点推进（锚点③）承担。
					if (!bySelf) t.ackCount++;
				}
				t.lastDisposition.set(id, (e["disposition"] as string) ?? "待处置");
				t.lastDispositionAt.set(id, e.at);
				t.unacked.delete(id);
				break;
			}
			case "void":
				// 自伤豁免·观察面跳过（假唤醒修复单 C）：本会话项目的 void（死信 GC /
				// 自产清账）不翻转指纹（voidedIds/unacked 前态保持）；他会话项目 void
				// 照常 fold（世界变化）。
				if (selfOrigin || selfProject) {
					const evOrigin = typeof e["originSessionId"] === "string" ? (e["originSessionId"] as string) : undefined;
					const evProject = typeof e.project === "string" ? e.project : undefined;
					const bySelf = evOrigin ? evOrigin === selfOrigin : Boolean(selfProject && evProject && projectKey(evProject) === projectKey(selfProject));
					if (bySelf) break;
				}
				// 死信逻辑作废（BOARD-EVENTS-UNIFY §8）：默认视图隐藏，记录仍在
				// board-ledger-unify 单③b：void 键收双字段——写侧历史两态（recordId /
				// deliveryId）同指一条投递（mailbox-sweep 写 deliveryId，void-stale/清账
				// 脚本写 recordId），读侧只认 recordId 曾致 deliveryId 键 void 零交集、
				// 死账永远销不掉（真机实证：adaptixc2 旧总线 id 95 笔待处置）。
				{
					const vid = (e["recordId"] ?? e["deliveryId"]) as string | undefined;
					if (vid) {
						t.voidedIds.add(vid);
						t.unacked.delete(vid);
					}
				}
				break;
			case "reconcile": {
				// 对账推断（窗口消亡等）：inferredPhase 终态可采（P3a：相位字段退役后
				// 终态唯一来源 = 事件）；running/未知值不改。
				const inferred = (e["inferredPhase"] as string) ?? "";
				if (inferred === "exited" || inferred === "closed" || inferred === "dead-inferred") {
					t.phase = inferred;
					t.lastExitAt = e.at;
				}
				break;
			}
			case "intervene":
				// 人工干预（steer/abort）：与 ack 同列催办解除证据（"人已经动过了"）
				t.lastInterventionAt = e.at;
				break;
			case "spawn":
			case "adopt":
			case "reopen":
				// P3b 承诺清单：goal（取首个非空，不可原地改写）+ startedAt（已等时长取数）
				if (!t.startedAt) t.startedAt = e.at;
				// origin-retire 单：事件面归属 project fold（首个非空）
				if (!t.project && typeof e.project === "string" && e.project) t.project = e.project;
				if (!t.goal && typeof e["goal"] === "string" && (e["goal"] as string).trim()) t.goal = (e["goal"] as string).trim();
				// 契约标记（2026-11-21 看板合一拍板⑥）：spawn 事件的 originSessionId =
				// 派遣契约的事件面真源（fold 取首个非空，不可原地改写）。
				if (!t.originSessionId && typeof e["originSessionId"] === "string" && (e["originSessionId"] as string).trim()) {
					t.originSessionId = (e["originSessionId"] as string).trim();
				}
				break;
			default:
				break; // spawn/adopt/reopen/system：不改相位（system 另算）
		}
	}
	// DebtView：未答提问 / 回执超 24h 未处置 / 有欠账 / 需追问（取每个投递的最新处置）
	const debts: DebtItem[] = [];
	for (const t of tabs.values()) {
		const ids = new Set([...t.unacked.keys(), ...t.lastDisposition.keys()]);
		for (const id of ids) {
			if (t.voidedIds.has(id)) continue; // 死信作废：默认视图隐藏（记录仍在）
			const unackedInfo = t.unacked.get(id);
			const disposition = t.lastDisposition.get(id);
			if (unackedInfo) {
				if (unackedInfo.kind === "提问") {
					debts.push({ deliveryId: id, tab: t.tab, kind: unackedInfo.kind, settledAt: unackedInfo.settledAt, debtType: "question-unanswered" });
				}
				const at = Date.parse(unackedInfo.settledAt);
				if (Number.isFinite(at) && now - at > staleMs) {
					debts.push({ deliveryId: id, tab: t.tab, kind: unackedInfo.kind, settledAt: unackedInfo.settledAt, debtType: "receipt-unhandled" });
				}
			} else if (disposition === "有欠账") {
				debts.push({ deliveryId: id, tab: t.tab, kind: "?", settledAt: "", debtType: "disposition-debt" });
			} else if (disposition === "需追问") {
				debts.push({ deliveryId: id, tab: t.tab, kind: "?", settledAt: "", debtType: "disposition-followup" });
			}
		}
	}
	return { tabs, debts, degraded: false };
}

/* ------------------------------------------------------------------ */
/* 五态判定（互斥取最高优先）                                           */
/* ------------------------------------------------------------------ */

export interface StateContext {
	/** 存活核对结论：true=在跑判据成立；false=核对确认不在跑；undefined=不可判定。 */
	alive?: boolean;
	/** 异常信号（watchdog 未标注 / error streak / 单命令超时）。 */
	anomaly?: boolean;
}

export function stateOf(tab: ProjectionTab, ctx: StateContext = {}, opts: FoldOptions = {}): BoardFiveState {
	if (ctx.alive) return "在跑";
	if (unansweredQuestions(tab) > 0) return "待答";
	if (ctx.anomaly) return "异常";
	if (debtsOf(tab, opts).length > 0) return "挂账";
	if (tab.phase !== "running") return "已结束";
	// 件三（board-ledger-unify）：净欠账全为 manual（人工对话驱动）→ 等价已处置
	//（历史照 fold；unacked.size 含 manual，不能用「unacked.size===0」判已结束）。
	const netPending = [...tab.unacked.values()].filter((d) => !d.manual).length;
	if (tab.deliverCount > 0 && netPending === 0) return "已结束";
	if (tab.unacked.size > 0 && netPending === 0) return "已结束"; // manual-only 行（无 deliverCount 可判时同口径）
	// 事件流说 running 但存活不可判定：保守按在跑（调用方可用 alive=false 压下）
	return "在跑";
}

/** 该 tab 的未答提问（件三口径：manual 投递不计——人工对话驱动的回复不是向 origin 的提问）。 */
export function unansweredQuestions(tab: ProjectionTab): number {
	let n = 0;
	for (const d of tab.unacked.values()) if (d.kind === "提问" && !d.manual) n++;
	return n;
}

/** 该 tab 的 DebtView（挂账判据：有欠账/需追问/回执超 24h 未处置）。 */
export function debtsOf(tab: ProjectionTab, opts: FoldOptions = {}): DebtItem[] {
	const now = opts.now ?? Date.now();
	const staleMs = opts.receiptStaleMs ?? RECEIPT_STALE_MS_DEFAULT;
	const out: DebtItem[] = [];
	const ids = new Set([...tab.unacked.keys(), ...tab.lastDisposition.keys()]);
	for (const id of ids) {
		if (tab.voidedIds?.has(id)) continue; // 死信作废：默认视图隐藏（记录仍在）
		const un = tab.unacked.get(id);
		const disp = tab.lastDisposition.get(id);
		if (disp === "有欠账") out.push({ deliveryId: id, tab: tab.tab, kind: "?", settledAt: "", debtType: "disposition-debt" });
		else if (disp === "需追问") out.push({ deliveryId: id, tab: tab.tab, kind: "?", settledAt: "", debtType: "disposition-followup" });
		else if (un) {
			// 件三（board-ledger-unify）：manual 投递不进债面（人工对话驱动的回复
			// 不是任务交付，回执超时也是用户自己的对话节奏）。
			if (un.manual) continue;
			const at = Date.parse(un.settledAt);
			if (Number.isFinite(at) && now - at > staleMs) {
				out.push({ deliveryId: id, tab: tab.tab, kind: un.kind, settledAt: un.settledAt, debtType: "receipt-unhandled" });
			}
		}
	}
	return out;
}

/** 五态总计（页脚一行口径）：`在跑 N · 待答 N · 异常 N · 挂账 N`（已结束不进页脚）。 */
export function stateCounts(states: BoardFiveState[]): { running: number; pending: number; anomaly: number; debt: number } {
	const c = { running: 0, pending: 0, anomaly: 0, debt: 0 };
	for (const s of states) {
		if (s === "在跑") c.running++;
		else if (s === "待答") c.pending++;
		else if (s === "异常") c.anomaly++;
		else if (s === "挂账") c.debt++;
	}
	return c;
}

export function stateCountsLine(states: BoardFiveState[]): string {
	const c = stateCounts(states);
	return `在跑 ${c.running} · 待答 ${c.pending} · 异常 ${c.anomaly} · 挂账 ${c.debt}`;
}

/* ------------------------------------------------------------------ */
/* 拉模式消费端（拍板 §8）：直通渲染只留 提问 / 系统通知 一行唤起          */
/* ------------------------------------------------------------------ */

export type DeliveryRenderMode =
	/** 只落事件+计数：不渲染卡片、不注入、不通知。 */
	| "silent"
	/** 一行唤起（不带正文）：卡片/通知只有抬头行。 */
	| "oneline";

/** 拉模式判定（纯函数；§15 定稿）：提问只落事件+看板⚑计数（watchdog 提问超时兜底）；仅系统通知一行唤起。 */
export function deliveryRenderMode(kind: string, isSystem: boolean): DeliveryRenderMode {
	return isSystem ? "oneline" : "silent";
}

/* ------------------------------------------------------------------ */
/* IO：读全部项目的事件日志并 fold（跨项目合并：tab 生命周期机器全局）    */
/* ------------------------------------------------------------------ */

/* 投影快照（BOARD-EVENTS-UNIFY §4：折叠快照 = 缓存，可删可重建）。
 * 失效判据 = 各项目日志字节数+mtime（append-only 只增不改，任一变即失效）
 * 误命中）；命中 → 免全量重放；未命中 → 重放后重写快照。快照损坏/删除 →
 * 下次读自动重放重建，投影结果逐字节一致（可重建验收）。 */

interface SnapshotTabJson {
	tab: string;
	sessionId?: string;
	phase: ProjectionTab["phase"];
	originSessionId?: string;
	unacked: [string, { id: string; kind: string; settledAt: string; summary?: string }][];
	ackedTurns?: string[];
	tabId?: string;
	lastReadAt?: string;
	lastDisposition: [string, string][];
	lastDispositionAt?: [string, string][];
	lastExitAt?: string;
	lastInterventionAt?: string;
	voided: string[];
	goal?: string;
	startedAt?: string;
	deliverCount: number;
	ackCount: number;
	downlinkCount: number;
	consumeCount: number;
	/** v2 起：未消费下行数（按 id 配对；v1 快照视为未命中自动重建）。 */
	outstanding: number;
}

/** 快照结构世代（2026-11-11 单 5 增）：投影字段集变化必须 +1。
 *  背景：旧版进程写的 v2 快照没有 readIds/lastReadAt/lastExitAt，stamps 命中后
 *  被当作权威 → 退场未读恒 1（幽灵未读，不可销、不可定位、还触发唤醒）。 */
const SNAPSHOT_GEN = 4; // v4: ackedTurns added (pull-mode leg B); older snapshots rebuild

interface SnapshotFileJson {
	v: 2;
	/** 结构世代；缺失/不等 = 不命中，强制重放重建。 */
	gen?: number;
	/** 每项目失效判据：slug → [字节数, mtimeMs]。 */
	stamps: Record<string, [number, number]>;
	tabs: SnapshotTabJson[];
}

function snapshotPathOf(root: string): string {
	return join(root, "snapshot.json");
}

function projectionToSnapshot(proj: Projection, stamps: Record<string, [number, number]>): SnapshotFileJson {
	return {
		v: 2,
		gen: SNAPSHOT_GEN,
		stamps,
		tabs: [...proj.tabs.values()].map((t) => ({
			tab: t.tab,
			...(t.sessionId ? { sessionId: t.sessionId } : {}),
			phase: t.phase,
			unacked: [...t.unacked.entries()],
			ackedTurns: [...t.ackedTurns],
			...(t.tabId ? { tabId: t.tabId } : {}),
			...(t.lastReadAt ? { lastReadAt: t.lastReadAt } : {}),
			lastDisposition: [...t.lastDisposition.entries()],
			lastDispositionAt: [...t.lastDispositionAt.entries()],
			...(t.lastExitAt ? { lastExitAt: t.lastExitAt } : {}),
			...(t.lastInterventionAt ? { lastInterventionAt: t.lastInterventionAt } : {}),
			voided: [...t.voidedIds],
			...(t.goal !== undefined ? { goal: t.goal } : {}),
			...(t.startedAt !== undefined ? { startedAt: t.startedAt } : {}),
			...(t.originSessionId ? { originSessionId: t.originSessionId } : {}),
			deliverCount: t.deliverCount,
			ackCount: t.ackCount,
			downlinkCount: t.downlinkCount,
			consumeCount: t.consumeCount,
			outstanding: t.outstandingDownlink,
		})),
	};
}

function snapshotToProjection(s: SnapshotFileJson): Projection {
	const tabs = new Map<string, ProjectionTab>();
	for (const t of s.tabs) {
		// 行键与 fold 对齐：sessionId ?? tab（v3 快照；旧 v2 快照已被 GEN 失效）
		tabs.set(
			t.sessionId ?? t.tab,
			{
				tab: t.tab,
				...(t.sessionId ? { sessionId: t.sessionId } : {}),
				phase: t.phase,
				unacked: new Map(t.unacked),
				ackedTurns: new Set((t as { ackedTurns?: string[] }).ackedTurns ?? []),
				...((t as { tabId?: string }).tabId ? { tabId: (t as { tabId?: string }).tabId } : {}),
				...((t as { lastReadAt?: string }).lastReadAt ? { lastReadAt: (t as { lastReadAt?: string }).lastReadAt } : {}),
				lastDisposition: new Map(t.lastDisposition),
				lastDispositionAt: new Map(t.lastDispositionAt ?? []),
				...((t as { lastExitAt?: string }).lastExitAt ? { lastExitAt: (t as { lastExitAt?: string }).lastExitAt } : {}),
				...((t as { lastInterventionAt?: string }).lastInterventionAt ? { lastInterventionAt: (t as { lastInterventionAt?: string }).lastInterventionAt } : {}),
				voidedIds: new Set(t.voided),
				...(t.goal !== undefined ? { goal: t.goal } : {}),
				...(t.startedAt !== undefined ? { startedAt: t.startedAt } : {}),
				...((t as { originSessionId?: string }).originSessionId ? { originSessionId: (t as { originSessionId?: string }).originSessionId } : {}),
				deliverCount: t.deliverCount,
				ackCount: t.ackCount,
				downlinkCount: t.downlinkCount,
				consumeCount: t.consumeCount,
				outstandingDownlink: t.outstanding ?? Math.max(0, t.downlinkCount - t.consumeCount),
			},
		);
	}
	// debts 不入快照（依赖 now 的相对判据，每次现算；fold 逻辑单一来源）
	return { tabs, debts: [], degraded: false } as Projection;
}

/** 逐项重算 debts（快照命中路径也要走：判据含 now，不缓存）。 */
function recomputeDebts(proj: Projection, opts: FoldOptions): Projection {
	const synth: TabEvent[] = [];
	for (const t of proj.tabs.values()) {
		for (const [id, u] of t.unacked) {
			if (t.voidedIds.has(id)) continue; // 死信作废：不进 DebtView
			synth.push({
				v: 1, id: `snap-${t.tab}-${id}`, at: u.settledAt, type: "deliver", tab: t.tab,
				...(t.sessionId ? { sessionId: t.sessionId } : {}),
				deliveryId: id, kind: u.kind, settledAt: u.settledAt,
			});
		}
		for (const [id, disp] of t.lastDisposition) {
			if (t.voidedIds.has(id)) continue;
			synth.push({
				v: 1, id: `snap-ack-${t.tab}-${id}`, at: "1970-01-01T00:00:00.000Z", type: "ack", tab: t.tab,
				...(t.sessionId ? { sessionId: t.sessionId } : {}),
				deliveryId: id, disposition: disp,
			});
		}
	}
	const full = foldProjection(synth, opts);
	return { ...proj, debts: full.debts };
}

/**
 * 读 stateRoot/events/<slug>/events.jsonl 全部项目合并 fold。按事件 at 稳定
 * 排序（事件 id 带毫秒时间戳，跨日志并发写入仍可回放）。任一目录读失败 →
 * degraded（保守降级，不虚计）；无任何事件 = 正常空投影。
 */
export function readProjection(stateRoot?: string, opts: FoldOptions = {}): ProjectionResult {
	const root = join(resolveEventsRoot(undefined, stateRoot), "..");
	let slugs: string[] = [];
	try {
		slugs = existsSync(root)
			? readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name)
			: [];
	} catch (e) {
		return { degraded: true, reason: `events dir unreadable: ${e instanceof Error ? e.message : String(e)}` };
	}
	// 先取各日志失效戳（字节数+mtime，append-only 只增不改，二者任一变即失效）：全部命中快照 → 免重放
	const stamps: Record<string, [number, number]> = {};
	for (const slug of slugs) {
		try {
			const st = statSync(join(root, slug, "events.jsonl"));
			stamps[slug] = [st.size, st.mtimeMs];
		} catch {
			stamps[slug] = [0, 0]; /* 无日志文件 */
		}
	}
	let cached: Projection | undefined;
	try {
		const parsed = JSON.parse(readFileSync(snapshotPathOf(root), "utf8")) as SnapshotFileJson;
		if (
			parsed?.v === 2 &&
			parsed.gen === SNAPSHOT_GEN &&
			Array.isArray(parsed.tabs) &&
			JSON.stringify(parsed.stamps) === JSON.stringify(stamps)
		) {
			cached = snapshotToProjection(parsed);
			// 自产回执排除（2026-11-22 单）：快照回放不掺入排除逻辑（fold 侧无此状态），
			// 命中路径在此补滤——unacked 层仅此一处消费排除集；排除读不回写快照（见下），
			// 快照内 unacked 永远是完整态，本滤幂等无损。
			if (opts.excludeDeliverSessionIds?.size) {
				for (const t of cached.tabs.values()) {
					if (t.sessionId && opts.excludeDeliverSessionIds.has(t.sessionId)) {
						t.unacked.clear();
					}
				}
			}
		}
	} catch {
		/* 无快照/坏快照：全量重放重建（可丢弃可重建） */
	}
	if (!cached) {
		const all: TabEvent[] = [];
		for (const slug of slugs) {
			const dirPath = join(root, slug);
			let isDir = false;
			try {
				isDir = statSync(dirPath).isDirectory();
			} catch (e) {
				return { degraded: true, reason: `events/${slug} unreadable: ${e instanceof Error ? e.message : String(e)}` };
			}
			if (!isDir) return { degraded: true, reason: `events/${slug} not a directory` };
			try {
				all.push(...readEvents(dirPath));
			} catch (e) {
				return { degraded: true, reason: `events/${slug} unreadable: ${e instanceof Error ? e.message : String(e)}` };
			}
		}
		all.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

		const folded = foldProjection(all, opts);
		// 快照回写（失败不致命：下次重放）；debts 依赖 now 不入快照。
		// 自产回执排除读不回写快照（排除集是读视角，不是事件态——回写会把排除后的
		// unacked 固化进缓存，无排除的读会丢账；见命中路径的幂等补滤）。
		const dir = snapshotPathOf(root);
		// 自产回执排除 / 本会话处置豁免（2026-11-22 单 + 假唤醒修复单 C）：排除/豁免
		// 是读视角不是事件态——回写会把过滤后的观察面固化进缓存，全量读丢账。
		// 快照永远存完整 fold 态；命中路径的补滤与 stamps 失效共同保证排除读正确。
		const skipSnapshotWrite = Boolean(opts.excludeDeliverSessionIds?.size) || Boolean(opts.selfOrigin) || Boolean(opts.selfProject);
		const tmp = `${dir}.${process.pid}.tmp`;
		try {
			let st: import("node:fs").Stats | undefined;
			try { st = statSync(dir); } catch { /* 不存在 = 首次写入 */ }
			if (!skipSnapshotWrite && (!st || st.isFile())) writeFileSync(tmp, JSON.stringify(projectionToSnapshot({ ...folded, debts: [] }, stamps), null, "\t"));
			renameSync(tmp, dir);
		} catch {
			/* 快照写不进（含目录型测试场地）：投影仍可用 */
		}
		return folded;
	}
	// 快照命中：unacked 带 settledAt，重算 debts（含回执超时相对判据）
	return recomputeDebts(cached, opts);
}
