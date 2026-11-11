/**
 * watchdog-core — tab 异常 watchdog 的纯逻辑（BACKLOG.md 置顶节"tab 异常
 * 自愈回路"）。零 LLM、确定性；唯一写路径是投递 mailbox 唤醒邮件（运行器
 * 脚本做，本模块只判定）。
 *
 * 五类信号（优先零估算信号，报警=通知 origin 判断，不自动处置）：
 * ① 挂起未答 ask_user 超时——台账（board ledger）pendingQuestions>0 且
 *    事件时间超阈；origin 地址 = 台账文件名（即 origin sessionId）。
 * ② dispatched 但事件静默超阈（活动相位）——快照 dispatched=true、
 *    phase != idle 且 lastEventAt 超阈（idle 相位归 silent-idle，不重叠）。
 * ③ 单命令运行超长——快照 currentTool.startedAt 超阈（新增字段；旧快照
 *    缺字段则信号不可得，跳过不误报）。
 * ④ overdue 超时未回执——台账（P7 board 生命周期台账）tab 仍 running 且
 *    lastAt 超阈：疑似契约违约（不 return）或死亡无痕（无 tombstone）。
 * ⑤ silent-idle 长时间静默——快照 dispatched 且 phase=idle、lastEventAt
 *    超阈（独立阈值、更短）：干完活在发呆，疑似忘记 return 契约。
 * ⑥ err-burst 连续失败——快照 failStreak ≥ N：疑似死磕错误路线。
 * 未采纳候选（取舍理由见 DESIGN-final §7 Phase 9 实施记录）：stagnant/
 * unresponsive（与②同数据源同语义）、budget（台账无预算字段）、
 * deep-check/scope-drift（非纯机械，违背零 LLM 口径）、origin-long-turn
 * （设计文档明示 backlog，不改变 P9 范围）。
 *
 * 去重冷却：同 (origin, tab, 信号) 在冷却窗内只报一次（状态文件由运行器
 * 持久化、本模块纯更新）。
 */

/* ------------------------------------------------------------------ */
/* 阈值（env 可配，分钟）                                              */
/* ------------------------------------------------------------------ */

export interface WatchdogThresholds {
	/** ① 未答问题超时（分钟）。 */
	questionMin: number;
	/** ② 回合内整体挂死：非空闲相位整体无事件超阈（分钟，§15 定稿新增专项）。 */
	turnHungMin: number;
	/** ③ 单命令运行（分钟）。 */
	cmdMin: number;
	/** ④ 超时未回执：台账 running 距 lastAt（分钟）。 */
	overdueMin: number;
	/** ⑥a 运行龄超长（分钟，§15 新增）。 */
	ageOverMin: number;
	/** ⑥b 轮次超多（次，§15 新增）。 */
	turnsMax: number;
	/** ⑥c ctx 水位近压缩阈（百分比 0-100，§15 新增）。 */
	ctxNearCompactPercent: number;
	/** ⑥ 连续工具失败次数（failStreak ≥ N 即告警）。 */
	errBurst: number;
	/** 冷却窗（分钟）：同信号重复告警的最小间隔。 */
	cooldownMin: number;
	/** 全局最小唤醒间隔（分钟，护栏 18）：任一告警后的全局静默窗。 */
	globalCooldownMin: number;
	/** ⑦ DebtView：kind:提问 未答超时（分钟，BOARD-EVENTS-UNIFY §8 拍板，默认 30）。 */
	debtQuestionMin: number;
	/** ⑧ DebtView：回执未处置超时（分钟，拍板 24h）。 */
	receiptUnhandledMin: number;
	/** ⑨ 交付唤起：origin 空闲超阈且有无敲过的未消费投递（分钟，env PI_PPS_DELIVERY_WAKE_IDLE_MIN，默认 10）。 */
	deliveryWakeIdleMin: number;
	/** ⑩ 出向超时：下行投递后未被 tab 领取/消费（分钟，env PI_PPS_WD_OUT_STUCK_MIN，默认 30；§15.4 #9）。 */
	outStuckMin: number;
	/** ⑪ 畸形工具调用连发：同工具连续空壳调用 ≥ N（env PI_PPS_WD_TOOL_VOID_MAX，默认 3；§15.4 #8）。 */
	toolVoidBurstMax: number;
}

export function resolveThresholds(env: Record<string, string | undefined> = process.env): WatchdogThresholds {
	const num = (name: string, def: number): number => {
		const n = Number(env[name]);
		return Number.isFinite(n) && n > 0 ? n : def;
	};
	return {
		questionMin: num("PI_PPS_WD_QUESTION_MIN", 30),
		turnHungMin: num("PI_PPS_WD_TURN_HUNG_MIN", 20),
		cmdMin: num("PI_PPS_WD_CMD_MIN", 10),
		overdueMin: num("PI_PPS_WD_OVERDUE_MIN", 60),
		ageOverMin: num("PI_PPS_WD_AGE_OVER_MIN", 120),
		turnsMax: num("PI_PPS_WD_TURNS_MAX", 80),
		ctxNearCompactPercent: num("PI_PPS_WD_CTX_NEAR_COMPACT", 85),
		errBurst: num("PI_PPS_WD_ERR_BURST", 3),
		cooldownMin: num("PI_PPS_WD_COOLDOWN_MIN", 60),
		globalCooldownMin: num("PI_PPS_WD_GLOBAL_COOLDOWN_MIN", 5),
		debtQuestionMin: num("PI_PPS_WD_DEBT_QUESTION_MIN", 30),
		receiptUnhandledMin: num("PI_PPS_WD_RECEIPT_STALE_MIN", 24 * 60),
		deliveryWakeIdleMin: num("PI_PPS_DELIVERY_WAKE_IDLE_MIN", 10),
		outStuckMin: num("PI_PPS_WD_OUT_STUCK_MIN", 30),
		toolVoidBurstMax: num("PI_PPS_WD_TOOL_VOID_MAX", 3),
	};
}

/* ------------------------------------------------------------------ */
/* 数据形状（结构化最小视图，兼容旧快照缺字段）                          */
/* ------------------------------------------------------------------ */

/** 台账记录的 watchdog 视图（board-core TabRecord 的子集）。 */
export interface LedgerTabView {
	label: string;
	project?: string;
	status?: string;
	lastAt?: string;
	pendingQuestions?: number;
}

/** 快照的 watchdog 视图（snapshot.ts StatusSnapshot 的子集）。 */
export interface SnapshotView {
	sessionId: string;
	label: string;
	project: string;
	dispatched: boolean;
	phase: string;
	lastEventAt?: string;
	/** 新增字段；旧快照缺失 → 信号③不可得，跳过。 */
	currentTool?: { tool: string; summary: string; startedAt: string };
	/** 连续失败次数；旧快照缺失按 0。 */
	failStreak?: number;
	/** 连续模型调用错误次数；旧快照缺失按 0（补录四：与工具失败分 kind）。 */
	apiFailStreak?: number;
	/** 累计轮次（§15 新阈值规则坐标；旧快照缺失跳过对应规则）。 */
	turns?: number;
	/** ctx 水位（0-1；null/缺失 = 不可得，跳过水位规则）。 */
	ctxPercent?: number | null;
	/** episode 起始时间（运行龄取数）。 */
	startedAt?: string;
	/** 最后一次模型调用错误（截断原文+起始）；tab 侧自报。 */
	lastError?: { message: string; at: string };
	/** 同工具连续空壳调用（模型宣布 tool call 但从未执行）次数；旧快照缺失按 0（§15.4 #8）。 */
	voidStreak?: number;
	/** 空壳调用的工具名（voidStreak 的坐标）。 */
	lastVoidTool?: string;
	/** 本 episode 已投错误邮件时间（有则 provider-error 后备跳过，补录四③）。 */
	errorMailedAt?: string;
}

export type SignalKind =
	| "unanswered-question"
	| "turn-hung"
	| "long-command"
	| "overdue"
	| "age-overlong"
	| "turns-overmany"
	| "ctx-near-compact"
	| "err-burst"
	| "provider-error"
	// BOARD-EVENTS-UNIFY §8 P2：DebtView 两条新规则
	| "debt-question"
	| "receipt-unhandled"
	// 拉模式短延迟交付唤起（2026-11-10 拍板）：origin 空闲 + 未消费投递
	| "delivery-wake"
	// 2026-11-11 追单（§15.4 #9/#8）：出向超时 + 畸形工具连发
	| "out-stuck"
	| "tool-void-burst";

export interface WatchSignal {
	kind: SignalKind;
	/** origin 会话 id（mailbox 地址）。 */
	originSessionId: string;
	/** tab 会话 id（快照来源才有；台账来源缺省则空串）。 */
	tabSessionId: string;
	/** tab 展示标签。 */
	tabLabel: string;
	tabProject: string;
	/** 人读细节（进唤醒邮件正文）。 */
	detail: string;
	/** 信号锚时间（ISO），冷却 key 的一部分语义上用 kind+tab 即可。 */
	at: string;
}

/* ------------------------------------------------------------------ */
/* 信号判定（纯函数）                                                  */
/* ------------------------------------------------------------------ */

const ageMin = (at: string | undefined, now: number): number => {
	const t = Date.parse(at ?? "");
	if (!Number.isFinite(t)) return NaN;
	return (now - t) / 60000;
};

/**
 * 扫描一份台账（origin 视角）+ 本机全部快照，产出当前应告警的信号（未做
 * 冷却过滤——那是有状态的，见 pruneAndFilter）。
 */
export function evaluateSignals(
	ledgers: { originSessionId: string; updatedAt: string; tabs: Record<string, LedgerTabView> }[],
	snapshots: SnapshotView[],
	th: WatchdogThresholds,
	now: number,
): WatchSignal[] {
	const out: WatchSignal[] = [];

	// ① 挂起未答 ask_user + ④ 超时未回执（台账：origin 地址现成）
	for (const ledger of ledgers) {
		for (const tab of Object.values(ledger.tabs)) {
			if (tab.status === "exited" || tab.status === "dead-inferred") continue; // 自退 tab 的问题已撤销（bug② 同源语义）；GC 推断消亡行不再告警（补录十六）
			const age = ageMin(tab.lastAt ?? ledger.updatedAt, now);
			if (Number.isFinite(age)) {
				// ① 挂起未答 ask_user
				if (tab.pendingQuestions && tab.pendingQuestions > 0 && age >= th.questionMin) {
					out.push({
						kind: "unanswered-question",
						originSessionId: ledger.originSessionId,
						tabSessionId: "",
						tabLabel: tab.label,
						tabProject: tab.project ?? "?",
						detail: `${tab.label} 有 ${tab.pendingQuestions} 条挂起未答的 ask_user 已超 ${Math.round(age)} 分钟（阈值 ${th.questionMin}）`,
						at: tab.lastAt ?? ledger.updatedAt,
					});
				}
				// ④ overdue：台账视角的契约违约（含死亡无痕——无回执无自退）
				if (tab.status === "running" && age >= th.overdueMin) {
					out.push({
						kind: "overdue",
						originSessionId: ledger.originSessionId,
						tabSessionId: "",
						tabLabel: tab.label,
						tabProject: tab.project ?? "?",
						detail: `${tab.label}（${tab.project ?? "?"}）台账 running 距最近事件 ${Math.round(age)} 分钟（阈值 ${th.overdueMin}）：无回执无自退`,
						at: tab.lastAt ?? ledger.updatedAt,
					});
				}
			}
		}
	}

	// ②③⑥ + §15 新阈值规则（快照信号；只报机械事实，带轮次坐标）
	for (const snap of snapshots) {
		if (!snap.dispatched) continue;
		const turn = typeof snap.turns === "number" ? `第 ${snap.turns} 轮` : "";
		const coord = turn ? `（${turn}）` : "";
		const silentAge = ageMin(snap.lastEventAt, now);
		// ② 回合内整体挂死：非空闲相位整体无事件（回合结算缺失专项维度）
		if (snap.phase !== "idle" && Number.isFinite(silentAge) && silentAge >= th.turnHungMin) {
			out.push({
				kind: "turn-hung",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 回合内（phase=${snap.phase}）已 ${Math.round(silentAge)} 分钟无任何事件（阈值 ${th.turnHungMin}）${coord}`,
				at: snap.lastEventAt ?? "",
			});
		}
		// ⑥a 运行龄超长
		const startedAge = ageMin(snap.startedAt, now);
		if (Number.isFinite(startedAge) && startedAge >= th.ageOverMin) {
			out.push({
				kind: "age-overlong",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 运行龄已达 ${Math.round(startedAge)} 分钟超阈（${th.ageOverMin}）${coord}`,
				at: snap.startedAt ?? "",
			});
		}
		// ⑥b 轮次超多
		if (typeof snap.turns === "number" && snap.turns >= th.turnsMax) {
			out.push({
				kind: "turns-overmany",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 轮次已达 ${snap.turns} 超阈（${th.turnsMax}）`,
				at: snap.lastEventAt ?? "",
			});
		}
		// ⑥c ctx 水位近压缩阈
		if (typeof snap.ctxPercent === "number" && snap.ctxPercent * 100 >= th.ctxNearCompactPercent) {
			out.push({
				kind: "ctx-near-compact",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) ctx 水位 ${Math.round(snap.ctxPercent * 100)}% 近压缩阈（${th.ctxNearCompactPercent}%）${coord}`,
				at: snap.lastEventAt ?? "",
			});
		}
		// ⑪ 畸形工具连发（§15.4 #8）：同工具连续空壳调用 ≥ N——畸形=未执行即返回
		// （模型宣布 tool call 但从未进入执行），与 err-burst（执行了报错）判据区分
		const voidStreak = snap.voidStreak ?? 0;
		if (voidStreak >= th.toolVoidBurstMax) {
			out.push({
				kind: "tool-void-burst",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 工具 ${snap.lastVoidTool ?? "?"} 畸形调用连续 ${voidStreak} 次（阈 ${th.toolVoidBurstMax}；空壳调用未执行即返回，疑似模型/供应商异常，可 tab_remodel）${coord}`,
				at: snap.lastEventAt ?? "",
			});
		}
		// ⑥ err-burst：连续工具失败 ≥ N（§15 订正：按 网络不可达/供应商异常/逻辑失败
		// 分类计数，供应商类命中标注可 tab_remodel）
		const streak = snap.failStreak ?? 0;
		if (streak >= th.errBurst) {
			const cls = snap.lastError ? classifyFailure(snap.lastError.message) : "逻辑失败";
			const hint = cls === "供应商异常" ? "；供应商类失败，可 tab_remodel 换模型" : "";
			out.push({
				kind: "err-burst",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 已连续 ${streak} 次工具失败（阈值 ${th.errBurst}；最近一次分类：${cls}${snap.lastError ? `，@ ${snap.lastError.at}` : ""}）${hint}${coord}`,
				at: snap.lastEventAt ?? "",
			});
		}
		// ⑥b provider-error（后备，补录四③）：连续模型调用错误 ≥ N 且 tab 未自投
		// 错误邮件——专抓来不及发信的死法（硬杀/扩展未加载/投递通道失效）；
		// 快照带 errorMailedAt（同 episode tab 已带话）则跳过。供应商类失败，
		// 告警标注可 tab_remodel。
		const apiStreak = snap.apiFailStreak ?? 0;
		if (apiStreak >= th.errBurst && !snap.errorMailedAt && snap.lastError) {
			out.push({
				kind: "provider-error",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 已连续 ${apiStreak} 个错误回合（阈值 ${th.errBurst}，起于 ${snap.lastError.at}）；供应商类失败，可 tab_remodel 换模型。错误原文：${snap.lastError.message}`,
				at: snap.lastError.at,
			});
		}
		// ③ 单命令超长：仅新快照有 currentTool；旧快照缺字段 → 信号不可得，跳过
		const startedAt = snap.currentTool?.startedAt;
		if (startedAt) {
			const runAge = ageMin(startedAt, now);
			if (Number.isFinite(runAge) && runAge >= th.cmdMin) {
				out.push({
					kind: "long-command",
					originSessionId: "",
					tabSessionId: snap.sessionId,
					tabLabel: snap.label,
					tabProject: snap.project,
					detail: `${snap.label} (${snap.project}) 单命令 ${snap.currentTool?.tool} 已运行 ${Math.round(runAge)} 分钟超阈（${th.cmdMin}）${coord}：${snap.currentTool?.summary ?? ""}`,
					at: startedAt,
				});
			}
		}
	}
	return out;
}

/* ------------------------------------------------------------------ */
/** 失败分类（§15 订正）：err-burst 告警按类计数，供应商类可 tab_remodel。 */
export type FailureClass = "网络不可达" | "供应商异常" | "逻辑失败";

const NETWORK_PATTERNS = ["enotfound", "econnrefused", "econnreset", "ehostunreach", "enetunreach", "eai_again", "econnaborted", "getaddrinfo", "network error", "fetch failed", "socket hang up"];
const VENDOR_PATTERNS = ["429", "401", "403", "500", "502", "503", "504", "rate limit", "quota", "overloaded", "unauthorized", "invalid api key", "timeout", "timed out", "aborted", "service unavailable"];

/** 机械关键词分类：网络 → 供应商 → 逻辑（未见 vendon 关键词的保守归逻辑）。 */
export function classifyFailure(message: string): FailureClass {
	const m = message.toLowerCase();
	if (NETWORK_PATTERNS.some((p) => m.includes(p))) return "网络不可达";
	if (VENDOR_PATTERNS.some((p) => m.includes(p))) return "供应商异常";
	return "逻辑失败";
}

/* ------------------------------------------------------------------ */
// ⑦⑧ DebtView 信号（BOARD-EVENTS-UNIFY §8 拍板：watchdog 唯一唤起源）
/** 处置台账记录的 DebtView 视图（dispositions.DeliveryRecord 的子集）。 */
export interface DebtLedgerView {
	id: string;
	tab: string;
	kind: string;
	disposition: string;
	settledAt: string;
	/** origin 地址（delivery-ledger 文件名 = origin sessionId）。 */
	originSessionId: string;
}

/**
 * DebtView 两条新规则（watchdog 唯一主动唤起源的补充）：
 * ⑦ kind:提问 的投递未处置（待处置 = 未 ack）超 N 分钟（默认 30）→ debt-question；
 * ⑧ 回执（任意 kind）超 24h 未处置（待处置）→ receipt-unhandled。
 * 只对待处置判（已 ack 的投递终态已定，处置欠账走看板挂账视图，不再重复唤起）。
 */
/**
 * 出向超时下行视图（§15.4 #9）：mailbox 队列里未被领取/消费的 downlink 文件。
 * 传输层事实：downlink 消费即删（恰好一次），队列里龄 ≥ N 的 = 收方一直没来取。
 */
export interface OutStuckView {
	id: string;
	/** 收方 tab 会话 id（下行按接收方寻址）。 */
	toSessionId: string;
	/** 收方展示标签（坐标展示用；缺省 ?）。 */
	toLabel?: string;
	/** 入队时间（ISO）。 */
	queuedAt: string;
	/** 发方 origin 会话 id（告警收件人）。 */
	originSessionId: string;
}

/**
 * ⑩ 出向超时（§15.4 #9 拍板新增）：下行（origin→tab downlink）投递后超 N 分钟
 * 未被领取/消费 → 告警（同 debt-question 风格：冷却去重，非终身一次）；文本带
 * downlink id 坐标便于 tab_history 直达。
 */
export function evaluateOutStuckSignals(
	downlinks: OutStuckView[],
	th: WatchdogThresholds,
	now: number,
): WatchSignal[] {
	const out: WatchSignal[] = [];
	for (const d of downlinks) {
		const age = ageMin(d.queuedAt, now);
		if (!Number.isFinite(age) || age < th.outStuckMin) continue;
		out.push({
			kind: "out-stuck",
			originSessionId: d.originSessionId,
			tabSessionId: d.toSessionId,
			tabLabel: d.toLabel ?? "?",
			tabProject: "?",
			detail: `下行投递 ${d.id} → ${d.toLabel ?? d.toSessionId} 已 ${Math.round(age)} 分钟未被领取/消费（阈 ${th.outStuckMin} 分钟；tab_history 可直达查收）`,
			at: d.queuedAt,
		});
	}
	return out;
}

export function evaluateDebtSignals(
	deliveries: DebtLedgerView[],
	th: WatchdogThresholds,
	now: number,
): WatchSignal[] {
	const out: WatchSignal[] = [];
	for (const d of deliveries) {
		if (d.disposition !== "待处置") continue;
		const age = ageMin(d.settledAt, now);
		if (!Number.isFinite(age)) continue;
		if (d.kind === "提问" && age >= th.debtQuestionMin) {
			out.push({
				kind: "debt-question",
				originSessionId: d.originSessionId,
				tabSessionId: "",
				tabLabel: d.tab,
				tabProject: "?",
				detail: `${d.tab} 的提问投递 ${d.id} 已 ${Math.round(age)} 分钟未答未处置（阈值 ${th.debtQuestionMin}）`,
				at: d.settledAt,
			});
		}
		if (age >= th.receiptUnhandledMin) {
			out.push({
				kind: "receipt-unhandled",
				originSessionId: d.originSessionId,
				tabSessionId: "",
				tabLabel: d.tab,
				tabProject: "?",
				detail: `${d.tab} 的投递 ${d.id}（kind:${d.kind}）已超 24h 未处置（回执挂账）`,
				at: d.settledAt,
			});
		}
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* ⑨ 交付唤起（拉模式短延迟，2026-11-10 拍板）                          */
/* ------------------------------------------------------------------ */

/** 未消费投递的唤起视图（projection.unacked 权威态 / 旧账本待处置回放的精炼）。 */
export interface WakeDeliveryView {
	id: string;
	tab: string;
	kind: string;
	/** 交付（deliver）时间 ISO，「已等」时长起算点。 */
	settledAt: string;
	originSessionId: string;
	/** 接收方已终态（reported/exited/closed/dead-inferred）：不参与敲门（2026-11-11 拍板）。 */
	receiverTerminal?: boolean;
}

/**
 * 交付唤起判定（纯函数；去重状态由调用方持久化；2026-11-11 晨会拍板改语义：
 * 「新账敲门，旧账沉默」）：
 * - 候选 = 未消费投递 ∧ 接收方未终态 ∧ origin 空闲超 N 分钟 ∧ 该投递从未敲过
 *   （wakeState 无记录 = 新账）；旧债未消费不重敲（每沉默周期重发已废除）；
 * - 同一投递终身只敲一次：敲过即记 deliveryWakeAt，永不再敲（去重收敛为
 *   「新账一次」——账还在，只是不再敲门，明细与提醒走看板/工具拉取）；
 * - 冷启动豁免（2026-11-11 实测误报修复：04:11Z 首敲把 delivery-ledger 回放的
 *   19h 僵尸旧账当新账全量敲门，而看板进 N 只数投影 unacked → 「进 0 却敲」）：
 *   wakeState 为空（功能首跑/状态丢失）时，陈账（settledAt 距今 > 60min）静默
 *   登记不敲——历史积压不是新账；新账（≤60min）照敲（首封正常投递不牺牲）。
 * - 接收方已终态（reported/exited/closed/dead-inferred）的投递不参与敲门；
 * - origin 活跃（最后活动在 N 分钟内）→ 不敲（门铃贴尾自然搭便车）；
 * - origin 活动信号不可得（会话文件不在本机）→ 保守跳过，不盲敲。
 */
export function evaluateDeliveryWakeSignals(
	deliveries: WakeDeliveryView[],
	originLastActiveAt: Map<string, string>,
	th: WatchdogThresholds,
	now: number,
	wakeState: Record<string, string> = {},
): { signals: WatchSignal[]; wakeState: Record<string, string> } {
	const silenceMs = th.deliveryWakeIdleMin * 60000;
	const next = { ...wakeState };
	const coldStart = Object.keys(wakeState).length === 0;
	const out: WatchSignal[] = [];
	for (const d of deliveries) {
		if (d.receiverTerminal) continue; // 接收方已终态：不敲
		if (next[d.id]) continue; // 旧账（已敲过）：不重敲
		const lastActive = Date.parse(originLastActiveAt.get(d.originSessionId) ?? "");
		if (!Number.isFinite(lastActive)) continue; // 活动信号不可得：保守不敲
		if (now - lastActive < silenceMs) continue; // origin 活跃：不敲
		const settledMs = Date.parse(d.settledAt);
		const waited = Number.isFinite(settledMs) ? Math.max(0, now - settledMs) : 0;
		const at = new Date(now).toISOString();
		if (coldStart && waited > COLD_START_GRANDFATHER_MS) {
			next[d.id] = at; // 陈账静默登记：不是新账，不敲（冷启动豁免）
			continue;
		}
		next[d.id] = at;
		out.push({
			kind: "delivery-wake",
			originSessionId: d.originSessionId,
			tabSessionId: "",
			tabLabel: d.tab,
			tabProject: "?",
			detail: formatWakeLine(d.tab, d.kind, waited),
			at,
		});
	}
	return { signals: out, wakeState: next };
}

/** 唤起行文案（§15 定稿：走 watchdog 告警通道，不再单独 [唤起] 信封）；只此一行，永不带投递正文。 */
/** 冷启动豁免阈：陈账判定线（60min）；仅 wakeState 为空时生效。 */
const COLD_START_GRANDFATHER_MS = 60 * 60000;

export function formatWakeLine(tab: string, kind: string, waitedMs: number): string {
	return `[watchdog·交付唤起] ${tab} 投递未处置 · kind:${kind} · 已等 ${formatWaitDuration(waitedMs)}`;
}

export function formatWaitDuration(ms: number): string {
	const min = Math.floor(ms / 60000);
	if (min < 60) return `${min} 分钟`;
	const h = Math.floor(min / 60);
	const rest = min % 60;
	return rest === 0 ? `${h} 小时` : `${h} 小时 ${rest} 分`;
}

/* ------------------------------------------------------------------ */
/** 冷却去重（状态纯更新）                                              */
/* ------------------------------------------------------------------ */

export interface WatchdogState {
	/** key = `${kind}:${originSessionId}:${tabSessionId || tabLabel}` → 上次告警时间。 */
	lastAlertAt: Record<string, string>;
	/** 全局最近一次告警时间（护栏 18 全局最小唤醒间隔）。 */
	lastGlobalAlertAt?: string;
	/** ⑨ 交付唤起去重：deliveryId → 上次唤起 ISO（新账敲一次；旧账永不重敲）。 */
	deliveryWakeAt?: Record<string, string>;
}

export function emptyWatchdogState(): WatchdogState {
	return { lastAlertAt: {} };
}

export function signalKey(s: WatchSignal): string {
	return `${s.kind}:${s.originSessionId}:${s.tabSessionId || s.tabLabel}`;
}

/**
 * 冷却过滤 + 状态更新（返回本次应投递的信号与更新后的状态）。
 * globalCooldownMs > 0 时启用护栏 18 全局闸：静默窗内整批压下（不更新
 * per-signal 时间戳，信号不丢——下个 tick 自然重评）。
 */
export function pruneAndFilter(
	state: WatchdogState,
	signals: WatchSignal[],
	cooldownMs: number,
	now: number,
	globalCooldownMs = 0,
): { alerts: WatchSignal[]; state: WatchdogState } {
	if (globalCooldownMs > 0) {
		const lastGlobal = Date.parse(state.lastGlobalAlertAt ?? "");
		if (Number.isFinite(lastGlobal) && now - lastGlobal < globalCooldownMs) {
			return { alerts: [], state };
		}
	}
	const alerts: WatchSignal[] = [];
	const next: WatchdogState = { lastAlertAt: { ...state.lastAlertAt } };
	for (const s of signals) {
		const key = signalKey(s);
		const last = Date.parse(next.lastAlertAt[key] ?? "");
		if (Number.isFinite(last) && now - last < cooldownMs) continue;
		next.lastAlertAt[key] = new Date(now).toISOString();
		alerts.push(s);
	}
	if (alerts.length > 0) next.lastGlobalAlertAt = new Date(now).toISOString();
	return { alerts, state: next };
}

/* ------------------------------------------------------------------ */
/* origin 地址解析 + 唤醒邮件文案                                       */
/* ------------------------------------------------------------------ */

/**
 * 从 tab 会话条目（JSONL 解析结果）找最近一次派遣 enter 面包屑的 origin。
 * 无面包屑（非派遣 tab）→ null，不告警（正常 tab 零打扰）。
 */
export function findOriginInEntries(entries: unknown[]): { originSessionId: string; at: string } | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as { type?: string; customType?: string; data?: { from?: { sessionId?: string }; at?: string } };
		if (e?.type === "custom" && e.customType === "project-switch-enter") {
			const sid = e.data?.from?.sessionId;
			if (typeof sid === "string" && sid) {
				return { originSessionId: sid, at: typeof e.data?.at === "string" ? e.data.at : "" };
			}
		}
	}
	return null;
}

/** 唤醒邮件正文（经既有 mailbox 管道注入为 followUp，origin 收到即起回合）。
 *  P8 联动：blocked/needs-decision 同族信号（未答 ask_user）附 /handoff
 *  亲自接管建议；其余信号不带。 */
export function formatAlert(originProject: string, signals: (WatchSignal & { eventId?: string })[]): string {
	const lines = signals.map((s) => {
		const base = `- [${s.kind}]${s.eventId ? ` {event ${s.eventId}}` : ""} ${s.detail}`;
		return s.kind === "unanswered-question" ? `${base}\n  → 可 /handoff ${s.tabLabel} 亲自接管（附交接简报）` : base;
	});
	return [
		`[watchdog] ${originProject} 的 tab 出现 ${signals.length} 个异常信号（确定性轮询，未做任何处置，请判断）：`,
		...lines,
		"（处理完请用 watchdog_events 工具把每条 event 标注为 real（真问题）或 false-alarm（虚惊），供阈值校准）",
	].join("\n");
}

/* ------------------------------------------------------------------ */
/* 阈值反馈记录（watchdog-events.json；纯逻辑，落盘在 watchdog.ts）      */
/* ------------------------------------------------------------------ */

export type Verdict = "real" | "false-alarm";

export interface WatchdogEvent {
	id: string;
	kind: SignalKind;
	originSessionId: string;
	tabLabel: string;
	tabProject: string;
	detail: string;
	/** 告警时间（ISO）。 */
	at: string;
	/** origin 判定：真问题 / 虚惊（未标注为空，攒调参数据）。 */
	verdict?: Verdict;
	verdictAt?: string;
}

/** 追加事件（保留最新 maxEvents 条；返回新数组与带 id 的新事件）。 */
export function appendEvents(
	events: WatchdogEvent[],
	signals: WatchSignal[],
	mkId: (i: number) => string,
	maxEvents = 200,
): { events: WatchdogEvent[]; created: WatchdogEvent[] } {
	const created = signals.map((s, i) => ({
		id: mkId(i),
		kind: s.kind,
		originSessionId: s.originSessionId,
		tabLabel: s.tabLabel,
		tabProject: s.tabProject,
		detail: s.detail,
		at: s.at || new Date().toISOString(),
	}));
	return { events: [...events, ...created].slice(-maxEvents), created };
}

/** 标注判定（幂等：同值重标不变；改判更新 verdictAt）。 */
export function annotateEvent(
	events: WatchdogEvent[],
	id: string,
	verdict: Verdict,
	at = new Date().toISOString(),
): WatchdogEvent[] {
	// 幂等：无可变条目时返回原数组（引用相等，落盘方据此免写）
	const hit = events.find((e) => e.id === id);
	if (!hit || (hit.verdict === verdict && hit.verdictAt)) return events;
	return events.map((e) => (e.id === id ? { ...e, verdict, verdictAt: at } : e));
}
