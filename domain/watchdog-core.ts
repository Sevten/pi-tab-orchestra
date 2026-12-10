/**
 * watchdog-core — tab 异常 watchdog 的纯逻辑（BACKLOG.md 置顶节"tab 异常
 * 自愈回路"）。零 LLM、确定性；唯一写路径是投递 mailbox 唤醒邮件（运行器
 * 脚本做，本模块只判定）。
 *
 * **信号面 = 纯异常七信号**（退化模式矩阵单 2026-12-02 新增 A6/A7，与
 * `version.ts` 的 WATCHDOG_SIGNAL_KINDS 同源）：
 *  ④ err-burst        快照 failStreak ≥ N（连续工具失败）
 *  ⑤ provider-error   供应商报错（额度/限流/服务异常）
 *  ⑪ tool-void-burst  同工具连续空壳调用 ≥ N（宣布调用但从未执行）
 *  ⑩ out-stuck        下行投递后未被领取/消费超阈
 *  ② turn-hung        非空闲相位整体无事件超阈（回合结算缺失；本信号沿用历史名 turn，turn=pi turn_start=一次模型请求+工具执行=agent loop 步——与 tab_history 的 step 坐标同源，见 history-step 单 2026-12-03）
 *  ⑫ tool-loop        同回合内归一化命令重复 ≥ N ∧ 输出相同 ∧ 零状态变化（A6）
 *  ⑬ output-repetition 输出长度 >200 ∧ 后缀 50-gram 重复 ≥ N（A7，可 tab_remodel）
 *  ⑭ abn-turn-end    末个完成回合以截断类 stopReason 收尾后落入 idle（turn-hung 李生：
 *                    「结束了但结束得不正常」；去重绑定回合，永不为有 open 契约的业务
 *                    状态出信号——判定面零业务输入）
 *
 * **已退役、不得复活**（状态提醒类一律移入看板信息层，永不告警）：
 *  - ① 挂起未答提问超时、③ 单命令超长、④ overdue 未回执、
 *    ⑤ silent-idle 长时间静默、⑥ 轮次/运行龄/ctx 水位；
 *  - delivery-wake（投递唤醒）同期退役。
 *  催办（异常已呈现但超时无处置）用独立 kind `watchdog-urge` 落校准数据，
 *  不伪造成任何异常 kind。
 *
 * 去重冷却：同 (origin, tab, 信号) 在冷却窗内只报一次（状态文件由调用方
 * 持久化、本模块纯更新）。
 */

import { detectToolLoop, detectToolLoopExact, detectOutputRepetition } from "./tool-loop-core.ts";
import { ABN_TURN_CRITERIA, type AbnTurnHit, type LastAssistantFrame } from "./abn-turn-end.ts";

/* ------------------------------------------------------------------ */
/* 阈值（env 可配，分钟）                                              */
/* ------------------------------------------------------------------ */

export interface WatchdogThresholds {
	/** 回合内整体挂死：非空闲相位整体无事件超阈（分钟）。 */
	turnHungMin: number;
	/** 连续工具失败次数（failStreak ≥ N 即告警）。 */
	errBurst: number;
	/** 冷却窗（分钟）：同信号重复告警的最小间隔。 */
	cooldownMin: number;
	/** 全局最小唤醒间隔（分钟，护栏 18）：任一告警后的全局静默窗。 */
	globalCooldownMin: number;
	/** ⑦ DebtView：kind:提问 未答超时（分钟，BOARD-EVENTS-UNIFY §8 拍板，默认 30）。 */
	/** ⑧ DebtView：回执未处置超时（分钟，拍板 24h）。 */
	/** ⑩ 出向超时：下行投递后未被 tab 领取/消费（分钟，env PI_PPS_WD_OUT_STUCK_MIN，默认 30；§15.4 #9）。 */
	outStuckMin: number;
	/** ⑪ 畸形工具调用连发：同工具连续空壳调用 ≥ N（env PI_PPS_WD_TOOL_VOID_MAX，默认 3；§15.4 #8）。 */
	toolVoidBurstMax: number;
	/** 预期沉默期 grace（分钟，env PI_PPS_WD_SILENCE_GRACE_MIN，默认 10）：预报有效的沉默，超过 预报时长+grace 才报 turn-hung。 */
	silenceGraceMin: number;
	/** 预期沉默期上限（分钟，env PI_PPS_WD_SILENCE_MAX_MIN，默认 120）：单次预报最多买这么久的免报，防永久闭嘴。 */
	silenceMaxMin: number;
	/** A6 tool-loop：同回合内归一化命令重复阈值（env PI_PPS_WD_TOOL_LOOP_MIN，默认 5；退化模式矩阵单）。 */
	toolLoopRepeatMin: number;
	/** U3 E3: exact-call loop threshold (consecutive identical name+args). Default 8. */
	toolLoopExactMin: number;
	/** A7 output-repetition：后缀 n-gram 重复次数阈（env PI_PPS_WD_OUTPUT_REP_MIN，默认 10）。 */
	outputRepetitionMin: number;
}

export function resolveThresholds(env: Record<string, string | undefined> = process.env): WatchdogThresholds {
	const num = (name: string, def: number): number => {
		const n = Number(env[name]);
		return Number.isFinite(n) && n > 0 ? n : def;
	};
	return {
		turnHungMin: num("PI_PPS_WD_TURN_HUNG_MIN", 20),
		errBurst: num("PI_PPS_WD_ERR_BURST", 3),
		cooldownMin: num("PI_PPS_WD_COOLDOWN_MIN", 60),
		globalCooldownMin: num("PI_PPS_WD_GLOBAL_COOLDOWN_MIN", 5),
		outStuckMin: num("PI_PPS_WD_OUT_STUCK_MIN", 30),
		toolVoidBurstMax: num("PI_PPS_WD_TOOL_VOID_MAX", 3),
		silenceGraceMin: num("PI_PPS_WD_SILENCE_GRACE_MIN", 10),
		silenceMaxMin: num("PI_PPS_WD_SILENCE_MAX_MIN", 120),
		toolLoopRepeatMin: num("PI_PPS_WD_TOOL_LOOP_MIN", 5),
		toolLoopExactMin: num("PI_PPS_WD_TOOL_LOOP_EXACT_MIN", 8),
		outputRepetitionMin: num("PI_PPS_WD_OUTPUT_REP_MIN", 10),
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
	/** tool-loop 采集环（A6 信号源；旧快照缺失 = 无数据，信号跳过）。 */
	loopRing?: { tool: string; normalized: string; outputHash: string; stateSig?: string }[];
	/** U3 E3: file-touch counts in the turn window (B1 markers; a write breaks the exact loop). */
	bMarkers?: { fileTouchCounts: Record<string, number>; sawVerification: boolean; doneClaimed: boolean };
	/** A7 采集：最近一条 assistant 输出尾部。 */
	outputTail?: string;
	/** abn-turn-end 判据源：末条 assistant 的 provider stopReason（旧快照缺失 = 无数据，信号跳过）。 */
	lastStopReason?: string;
	/** 预期沉默期预报（第 3 单）：tab 自报「接下来 N 分钟预计无事件」。origin 派遣声明经 env 在 session_start 写入，tab 中途自报经 ctl expected-silence 命令写入——两路同归快照。 */
	expectedSilence?: { minutes: number; declaredAt: string };
}

/**
 * 信号面（2026-11-11 终稿，审计必修清理）：**纯异常五信号**。状态提醒类（未答提问/
 * 轮次/运行龄/单命令/ctx 水位/overdue/投递债/回执挂账）已移入看板信息层，永不告警；
 * 已退役 kind 不得复活（delivery-wake 同期退役）。催办事件用独立 kind
 * "watchdog-urge" 落校准数据（不伪造成 err-burst）。
 */
export type SignalKind =
	| "err-burst"
	| "provider-error"
	| "tool-void-burst"
	| "out-stuck"
	| "turn-hung"
	// 退化模式矩阵单（2026-12-02 用户批准立项）：A6 命令重复死循环 / A7 重复字符退化
	// ——两者均为提示性告警（L2），**不自动中断**（L4 禁用，中断权留给 PM）。
	| "tool-loop"
	| "output-repetition"
	// watchdog-abn-turn-end 单（2026-12-08 拍板）：第七信号——turn-hung 的李生信号，
	// 「结束了但结束得不正常」（截断类 stopReason 收尾后落入 idle；turn-hung 的
	// phase!=="idle" 门在 idle 永不命中，silent-idle 已退役，两者夹出 T8010 实证的
	// 4.5h 盲窗）。进 E2 异常面与看板呈现。
	| "abn-turn-end"
	| "watchdog-urge"
	// spawn-vanished-signal 单（2026-11-28 拍板）：第六信号/附加信号——呈现面是
	// watchdog 邮件直达 PM，不进看板异常面（E2_KINDS 不收录、evaluateSignals
	// 不评）；收录进事件 kind 联合仅为 watchdog-events.json 事件形态复用。
	| "spawn-vanished"
	// ledger-single-source-counting 单（2026-11-29）：投影↔台账互核哨兵缺口——呈现面
	// 复用 watchdog 反馈记录形态（可标注 real/false-alarm），不进看板异常面。
	// Same shape as spawn-vanished-signal / ledger-gap: presentation reuses the
	// watchdog feedback-record form, NOT part of the board anomaly face
	// (excluded from E2_KINDS).
	| "dropped-origin";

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
	/** 关联的投递 id（out-stuck = downlink id；其余信号为空）。
	 *  补录四十六：结构化独立字段，邮件/事件可机械取出，无需从 detail 正则抠。 */
	deliveryId?: string;
	/** 发方展示标签（信封 sender.label；缺失则评定时如实退「未知发方」）。
	 *  out-stuck 判定必然给出（字段完整性验收项）；其余信号本字段为空串。
	 *  设为可选：五信号构造面（evaluateSignals 等）不因新增字段而全面返工，
	 *  需要该字段的消费点一律按 `s.sender ?? ""` 或判定侧兜底读取。 */
	sender?: string;
	/** abn-turn-end 专属：异常回合的锚 entry id（去重键 = tabSessionId + 该 id）。 */
	abnTurnId?: string;
	/** 告警收件人（收件人解析结果，补录四十）：originSessionId = 该 tab 的 PM
	 *  （派遣方/owning origin），缺省即现行为；mailbox = 该会话的 mailbox 地址
	 *  （= mailbox 目录名，与 originSessionId 分属两套寻址，混用会投给不存在的会话）。
	 *  解析不到时如实标注「收件人未解析」，不伪造地址。 */
	recipient?: WatchRecipient;
}

/** 告警收件人（PM解析结果）：恒给出人读 label，解析失败如实标注。 */
export interface WatchRecipient {
	/** 人读收件人标签（tab 展示名 / 会话短 id）；未解析 = 「（收件人未解析）」形态。 */
	label: string;
	/** PM的 mailbox 地址（= 投信箱目录名）。 */
	mailbox: string;
	/** PM的 origin 会话 id（不含 mailbox 时为空——此时以 mailbox 转发/直接寻址）。 */
	originSessionId: string;
	/** 解析是否命中（false = 保守回退：现行为投递 + 正文如实标注）。 */
	resolved: boolean;
}

/** 未解析占位文案（单一来源；**禁止**退回裸 `?`——那是字段缺失，不是「解析不到」）。 */
export const RECIPIENT_UNRESOLVED = "收件人未解析";

/**
 * PM 收件人解析（补录四十，2026-11-17 用户拍板「watchdog 告警逐层归心」）：
 * 告警应定位到**该 tab 的 origin/PM**（即派遣它、持有它 ownership 的会话），
 * 而不是泛播。解析链（纯函数，候选表由调用方从磁盘现取）：
 *   ① tab 会话 id → 当前注册表里的 origin 会话 id（ownership 真源）；
 *   ② PM地址 = mailbox 目录名（与 originSessionId 分属两套寻址）；
 *   ③ 展示标签：能认出「该 PM的展示名」时用它（即该会话派出的 tab 的 origin 标签），
 *      否则退会话短 id；
 *   ④ ①② 任一缺失 → resolved:false，label 用 RECIPIENT_UNRESOLVED 占位，
 *      originSessionId/mailbox 退到调用方给的保守值（现行为），由调用方照旧投递。
 * 保守铁律：解析不到绝不猜地址；未解析 ≠ 不投递（回退现行为并如实标注）。
 */
export function resolveAlertRecipient(input: {
	/** 信号侧已有的 origin 会话 id（快照 dispatched 行由 origins 映射填、out-stuck 由信封 sender 填）。 */
	tabSessionId?: string;
	signalOriginSessionId: string;
	/** registry 行：tab 会话 id → { originSessionId?, label? }。 */
	tabs?: Record<string, { originSessionId?: string; label?: string }>;
	/** 当前 mailbox 地址表：会话 id → 地址（= 投信箱目录名）。 */
	mailboxes?: Record<string, string>;
	/** PM展示标签表：会话 id → 展示名（该会话派出的 tab 的 origin 标签）。 */
	roleLabels?: Record<string, string>;
}): WatchRecipient {
	const tabSid = input.tabSessionId ?? "";
	const regOrigin = tabSid ? input.tabs?.[tabSid]?.originSessionId : undefined;
	// 候选顺序：注册表（ownership 真源）优先，信号自带的 origin 兜底（老记录无 registry 行）。
	const candidates = [regOrigin, input.signalOriginSessionId].filter(
		(v): v is string => typeof v === "string" && v.length > 0,
	);
	for (const sid of candidates) {
		const box = input.mailboxes?.[sid];
		if (!box) continue;
		const label = input.roleLabels?.[sid] ?? shortRoleId(sid);
		return { label, mailbox: box, originSessionId: sid, resolved: true };
	}
	const fallbackBox = candidates.length > 0 ? (input.mailboxes?.[candidates[0]] ?? candidates[0]) : input.signalOriginSessionId;
	return {
		label: RECIPIENT_UNRESOLVED,
		mailbox: fallbackBox,
		originSessionId: input.signalOriginSessionId,
		resolved: false,
	};
}

/** 会话 id 的人读短形态（解析到会话但认不出展示名时用；不做猜测性改写）。 */
function shortRoleId(sid: string): string {
	return sid.length > 8 ? `会话 ${sid.slice(0, 8)}` : `会话 ${sid}`;
}

/** 告警收件人一行（进邮件正文与事件留痕；未解析如实标注，不用 `?`）。 */
export function recipientLine(r: WatchRecipient | undefined): string {
	if (!r) return `收件人 ${RECIPIENT_UNRESOLVED}（保守回退：按现行为投递）`;
	return r.resolved
		? `收件人 ${r.label}（PM解析命中）`
		: `收件人 ${RECIPIENT_UNRESOLVED}（保守回退：按原地址投递，请人工确认归属）`;
}

/* ------------------------------------------------------------------ */
/* 信号判定（纯函数）                                                  */
/* ------------------------------------------------------------------ */

/** 分钟级时长（watchdog detail 用）：不足 1 分钟记秒。 */
const fmtDurMin = (ms: number): string => (ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60000)}m`);

const ageMin = (at: string | undefined, now: number): number => {
	const t = Date.parse(at ?? "");
	if (!Number.isFinite(t)) return NaN;
	return (now - t) / 60000;
};

/**
 * turn-hung 有效阈值（第 3 单：预期沉默期预报）。
 * - 无预报或预报已到期：基线 th.turnHungMin（到期即恢复，不追认旧预报）。
 * - 有效预报（now < declaredAt + 预报分钟）：阈值抬到 max(基线, 预报分钟) + grace；
 *   预报分钟先戴帽 silenceMaxMin（防一次预报永久闭嘴）。预报分钟系数固定 1——
 *   预报本身就是 tab/origin 对时长的声明，再乘系数只会稀释语义；余量用 grace 表达。
 * - activeDeclared：命中告警时用于事件留痕（区分「真沉默」与「被预报延后的超时」）。
 */
export function resolveTurnHungThreshold(
	th: WatchdogThresholds,
	snap: SnapshotView,
	now: number,
): { thresholdMin: number; activeDeclared: number | null } {
	const es = snap.expectedSilence;
	if (!es || !(es.minutes > 0)) return { thresholdMin: th.turnHungMin, activeDeclared: null };
	const declaredAt = Date.parse(es.declaredAt);
	if (!Number.isFinite(declaredAt)) return { thresholdMin: th.turnHungMin, activeDeclared: null };
	const declared = Math.min(es.minutes, th.silenceMaxMin);
	if (now >= declaredAt + declared * 60000) return { thresholdMin: th.turnHungMin, activeDeclared: null };
	return { thresholdMin: Math.max(th.turnHungMin, declared) + th.silenceGraceMin, activeDeclared: declared };
}

/**
 * abn-turn-end 快照侧判定（纯函数，watchdog-abn-turn-end 单）：将快照的末条
 * assistant stopReason 装入 LastAssistantFrame 交给检测器。文本/toolCall 画像
 * 快照不携带（tail 与 ring 是别的信号的采集面），判据闭集现无以画像为输入的条目；
 * 未来若新增，须扩快照采集面后再接入。turnId：快照无 entry id，去重键退
 * `stopReason@lastEntryAt`（同一异常回合的快照冻结值不变 → 幂等；新回合写入新值）。
 */
export function detectAbnormalTurnEndFromSnapshot(
	snap: SnapshotView,
	now: number,
): AbnTurnHit & { turnId: string } | null {
	if (typeof snap.lastStopReason !== "string" || !snap.lastStopReason) return null;
	const frame: LastAssistantFrame = { stopReason: snap.lastStopReason, hasText: true, hasToolCall: false };
	for (const c of ABN_TURN_CRITERIA) {
		if (!c.test(frame)) continue;
		const turnId = `stopReason:${snap.lastStopReason}@${snap.lastEventAt ?? ""}`;
		return {
			abnormal: true,
			reason: c.name,
			evidence: `${c.evidence}; last assistant stopReason=${snap.lastStopReason}`,
			turnId,
		};
	}
	return null;
}

/**
 * 扫描一份台账（origin 视角）+ 本机全部快照，产出当前应告警的信号（未做
 * 冷却过滤——那是有状态的，见 pruneAndFilter）。
 */
export function evaluateSignals(
	ledgers: { originSessionId: string; updatedAt: string; tabs: Record<string, LedgerTabView> }[],
	snapshots: SnapshotView[],
	th: WatchdogThresholds,
	now: number,
	opts?: {
		/** abn-turn-end 已告回合（键 = `${tabSessionId}:${turnId}`）：在场且命中 → 不再报。 */
		abnTurnAlerted?: ReadonlySet<string>;
	},
): WatchSignal[] {
	const out: WatchSignal[] = [];

	// ② + ⑥ + ⑪（快照信号；只报机械事实，带坐标——turn=agent loop 步，history-step 单口径）
	for (const snap of snapshots) {
		if (!snap.dispatched) continue;
		const turn = typeof snap.turns === "number" ? `第 ${snap.turns} 步` : "";
		const coord = turn ? `（${turn}）` : "";
		const silentAge = ageMin(snap.lastEventAt, now);
		// ② 回合内整体挂死：非空闲相位整体无事件（回合结算缺失专项维度）。
		// 第 3 单：预期沉默期预报——有效预报内阈值抬到 max(基线， 预报时长)+grace，
		// 超过才报（事件留痕「超预报沉默」）；预报到期立即恢复基线（真实沉默照报）。
		const hung = resolveTurnHungThreshold(th, snap, now);
		// 单 B #4（2026-11-23 拍板）：watchdog timeout 感知——调用明确带长 timeout
		// 的不判 hung（「hung vs 长调用」误诊根治）；「无 timeout 声明又无事件」才告警。
		// 判据：currentTool 在场且已进行时长未超过其声明 timeout（机械提取自快照
		// summary 的 timeout Ns 字段，snapshot.summarizeToolArgs 原样携带）→ 静默
		// 视为命令真跑中，跳过 turn-hung。
		const toolQuiet = ((): { quiet: boolean; note: string } => {
			const ct = snap.currentTool;
			if (!ct?.startedAt) return { quiet: false, note: "" };
			const started = Date.parse(ct.startedAt);
			if (!Number.isFinite(started)) return { quiet: false, note: "" };
			const runningMs = now - started;
			const m = /timeout[ =:]?(\d+)s?/i.exec(ct.summary ?? "");
			if (!m) return { quiet: false, note: `；当前在跑 ${ct.tool}（无 timeout 声明，已 ${fmtDurMin(runningMs)}）` };
			const timeoutMs = Number(m[1]) * 1000;
			if (runningMs <= timeoutMs) return { quiet: true, note: `；当前在跑 ${ct.tool}（timeout ${m[1]}s，已 ${fmtDurMin(runningMs)}，未超）` };
			return { quiet: false, note: `；当前在跑 ${ct.tool}（timeout ${m[1]}s，已 ${fmtDurMin(runningMs)}，超时未回）` };
		})();
		if (snap.phase !== "idle" && Number.isFinite(silentAge) && silentAge >= hung.thresholdMin && !toolQuiet.quiet) {
			const trail = hung.activeDeclared
				? `；预期沉默期 ${hung.activeDeclared} 分钟（${snap.expectedSilence?.declaredAt} 申报，grace ${th.silenceGraceMin}）——超预报沉默`
				: snap.expectedSilence
					? `；曾预报沉默 ${snap.expectedSilence.minutes} 分钟，已到期恢复原阈值`
					: "";
			out.push({
				kind: "turn-hung",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 回合内（phase=${snap.phase}）已 ${Math.round(silentAge)} 分钟无任何事件（阈值 ${hung.thresholdMin}）${trail}${toolQuiet.note}${coord}`,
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
		// ⑫ A6 tool-loop（退化模式矩阵单）：同回合内归一化命令重复 ≥ N ∧ 输出哈希
		// 相等且非空 ∧ 期间零状态变化（stateSig 全等非空）。三条件复合——仅①必然伪阳
		//（合法轮询/重试/批量验证）。提示性告警，**不自动中断**（中断权留给 PM）。
		const loopRing = snap.loopRing ?? [];
		const loop = detectToolLoop(
			loopRing.map((o) => ({ tool: o.tool, summary: o.normalized, outputHash: o.outputHash, ...(o.stateSig ? { stateSig: o.stateSig } : {}) })),
			{ repeatMin: th.toolLoopRepeatMin },
		);
		if (loop.loop) {
			out.push({
				kind: "tool-loop",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 命令重复死循环疑示：${loop.command} 同回合重复 ${loop.repeatCount} 次、输出不变、期间零状态变化（阈值 ${th.toolLoopRepeatMin}；可能是合法轮询/批量验证，请人工判断；处置建议 tab_steer / tab_abort，本信号不自动中断）${coord}`,
				at: snap.lastEventAt ?? "",
		});
		}
		// U3 E3 variant: 8 consecutive identical tool calls (name + args fully
		// identical), no file write between them — the 200-step read-only grep
		// loop that no signal caught. Same kind (anomaly family), deduped by the
		// loop fingerprint below; wakes only for dispatched workers via the
		// existing E2 anomaly face.
		const loopExact = detectToolLoopExact(
			loopRing.map((o) => ({ tool: o.tool, normalized: o.normalized })),
			{ repeatMin: th.toolLoopExactMin, fileTouchCount: Object.values(snap.bMarkers?.fileTouchCounts ?? {}).reduce((a, b) => a + b, 0) },
		);
		if (loopExact.loop) {
			out.push({
				kind: "tool-loop",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 连续同调用疑示：${loopExact.command} 连续 ${loopExact.repeatCount} 次（名+参数全同，期间零文件写入，阈 ${th.toolLoopExactMin}；处置建议 tab_steer / tab_abort，本信号不自动中断）${coord}`,
				at: snap.lastEventAt ?? "",
			});
		}
		// ⑬ A7 output-repetition（退化模式矩阵单）：输出长度 >200 且后缀 50-gram
		// 重复 ≥ N ——典型供应商/token 级退化，告警 + 建议 tab_remodel。
		const rep = detectOutputRepetition(snap.outputTail ?? "", { repeatMin: th.outputRepetitionMin });
		if (rep.repetitive) {
			out.push({
				kind: "output-repetition",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 输出重复退化疑示：末段 50-gram 重复 ${rep.repeatCount} 次（阈 ${th.outputRepetitionMin}，输出长度 ${rep.length}）；典型供应商/token 级退化，建议 tab_remodel 换模型${coord}`,
				at: snap.lastEventAt ?? "",
			});
		}
		// ⑭ abn-turn-end（watchdog-abn-turn-end 单 2026-12-08）：turn-hung 的李生信号——
		// 「结束了，但结束得不正常」：末个完成回合以截断类 stopReason 收尾后落入 idle
		//（turn-hung 判据 phase!=="idle" 在此永不命中；silent-idle 已退役；idle 自退 24h
		// —— T8010 实证：三者的夹出 4.5h 零告警盲窗）。去重绑定回合（entryId）；
		// 判定面零业务输入（不碰契约/pending/投递——watchdog 只管 agent 健康度）。
		const abn = detectAbnormalTurnEndFromSnapshot(snap, now);
		if (abn) {
			const dedupeKey = `abn:${snap.sessionId}:${abn.turnId}`;
			const already = opts?.abnTurnAlerted?.has(dedupeKey) ?? false;
			if (!already) out.push({
				kind: "abn-turn-end",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 回合异常终止：${abn.evidence}——回合已结束落入 idle，turn-hung 不适用（idle 相位免检）；建议人工查看 tab_history 末回合后处置（tab_abort / tab_spawn 重派）${coord}`,
				at: snap.lastEventAt ?? "",
				...(abn.turnId ? { abnTurnId: abn.turnId } : {}),
			});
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
 * 出向超时下行视图（§15.4 #9）：mailbox 队列里未被领取/消费的 downlink 文件。
 * 传输层事实：downlink 消费即删（恰好一次），队列里龄 ≥ N 的 = 收方一直没来取。
 */
export interface OutStuckView {
	id: string;
	/** 收方 tab 会话 id（下行按接收方寻址）。 */
	toSessionId: string;
	/** 收方展示标签（坐标展示用；缺省则**如实退会话短 id**，不用 `?`）。 */
	toLabel?: string;
	/** 收方项目（registry 行才有；缺省如实退「项目未解析」）。 */
	toProject?: string;
	/** 入队时间（ISO）。 */
	queuedAt: string;
	/** 发方 origin 会话 id（告警收件人的保守退路）。 */
	originSessionId: string;
	/** 发方展示标签（信封 sender.label；out-stuck 告警的 sender 字段来源）。 */
	senderLabel?: string;
}

/**
 * ⑩ 出向超时（§15.4 #9 拍板新增）：下行（origin→tab downlink）投递后超 N 分钟
 * 未被领取/消费 → 告警（同 debt-question 风格：冷却去重，非终身一次）；文本带
 * downlink id 坐标便于 tab_history 直达。
 */

/**
 * 出向超时下行视图（§15.4 #9）：mailbox 队列里未被领取/消费的 downlink 文件。
 * 传输层事实：downlink 消费即删（恰好一次），队列里龄 ≥ N 的 = 收方一直没来取。
 */


/* ------------------------------------------------------------------ */
/* ⑨ 交付唤起（拉模式短延迟，2026-11-10 拍板）                          */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/** 冷却去重（状态纯更新）                                              */
/* ------------------------------------------------------------------ */


/**
 * 收方相位视图（out-stuck 假阳性修复单，2026-11-24 追加任务 A）：out-stuck 判定
 * 加收方快照相位检查所需的收方事实。三态：
 *   - 回合内且健康（phase ≠ idle 且未被 turn-hung 判挂死）→ 不告警（信会在收工
 *     后被领，这是正常排队——今天实证：worker 回合内健康长跑时排队信 38 分钟
 *     触发 out-stuck，实为 real-but-self-healing 假阳性）；
 *   - 空闲（phase = idle）且信龄超阈 → 告警（真 out-stuck：claim 轮询坏了/信件
 *     路径错误）；
 *   - 已退/无快照 → 维持告警（「未知·xxx」口径：收方不存在 = 投递真的没人收）。
 */
export interface OutStuckReceiverPhase {
	/** 收方会话 id（与 OutStuckView.toSessionId 配对）。 */
	sessionId: string;
	/** 机械相位（快照 phase；"idle" = 空闲等待输入）。 */
	phase: string;
	/** 收方最近事件时间（ISO；「健康」判据 = 距今未超 turn-hung 阈）。 */
	lastEventAt?: string;
}

/**
 * 收方相位健康判定（纯函数）：回合内且健康 = phase 非 idle 且最近事件未超
 * turn-hung 有效阈值（含预期沉默期预报抬阈，与 ② turn-hung 同判据——避免
 * 「turn-hung 不报但 out-stuck 报」的口径分裂）。
 */
export function receiverBusyAndHealthy(
	r: OutStuckReceiverPhase,
	th: WatchdogThresholds,
	now: number,
): boolean {
	if (r.phase === "idle") return false;
	const silentAge = ageMin(r.lastEventAt, now);
	if (!Number.isFinite(silentAge)) return false; // 无事件时间不可判：不按健康豁免
	const hung = resolveTurnHungThreshold(th, { sessionId: r.sessionId, label: "", project: "", dispatched: true, phase: r.phase, ...(r.lastEventAt ? { lastEventAt: r.lastEventAt } : {}) }, now);
	return silentAge < hung.thresholdMin;
}

/**
 * ⑩ 出向超时（§15.4 #9）：下行投递后超 N 分钟未被领取/消费 → 告警（冷却去重，
 * 通道 2 纪律：空闲才注/终身一次）；文本带 downlink id 坐标便于 tab_history 直达。
 * 2026-11-24 假阳性修复：收方回合内且健康时不告警（正常排队，信会在收工后被
 * 领）；空闲超阈或收方已退/无快照（含收方不在 receivers 里）才告警。
 */
export function evaluateOutStuckSignals(
	downlinks: OutStuckView[],
	th: WatchdogThresholds,
	now: number,
	receivers?: readonly OutStuckReceiverPhase[],
): WatchSignal[] {
	const out: WatchSignal[] = [];
	const receiverBySession = new Map((receivers ?? []).map((r) => [r.sessionId, r]));
	for (const d of downlinks) {
		const age = ageMin(d.queuedAt, now);
		if (!Number.isFinite(age) || age < th.outStuckMin) continue;
		// 收方相位检查（2026-11-24 假阳性修复）：回合内且健康 = 正常排队，不告警。
		const receiver = receiverBySession.get(d.toSessionId);
		if (receiver && receiverBusyAndHealthy(receiver, th, now)) continue;
		// 字段完整性（补录四十，补录四十六收紧口径）：四个归心字段一律机械可解析，
		// **禁止 `?`**（`?` 分不清「没取到」还是「取到了是问号」）。
		// 解析不到的命名口径（用户 2026-11-18 拍板）：`未知·<deliveryId 前 8 位>`——
		// 带上 id 前 8 位，使告警本身就能反查是哪一条下行，而不是"某个未知目标"。
		const shortId = d.id.slice(0, 8);
		const unknownName = `未知·${shortId}`;
		const toLabel = cleanLabel(d.toLabel) ?? unknownName;
		const toProject = cleanLabel(d.toProject) ?? unknownName;
		const sender = cleanLabel(d.senderLabel) ?? unknownName;
		// deliveryId 结构化独立字段（补录四十六）：邮件/事件里可直接取出，无需从正文正则抠。
		// toSessionId 是收方会话 id（可达性坐标），即使 label 解析不到也应保留。
		out.push({
			kind: "out-stuck",
			originSessionId: d.originSessionId,
			tabSessionId: d.toSessionId,
			tabLabel: toLabel,
			tabProject: toProject,
			sender,
			deliveryId: d.id,
			detail: `下行投递 ${d.id} → ${toLabel}（${toProject}）已 ${Math.round(age)} 分钟未被领取/消费（阈 ${th.outStuckMin} 分钟；发方 ${sender}；收方会话 ${d.toSessionId}；tab_history 可直达查收）`,
			at: d.queuedAt,
		});
	}
	return out;
}

/**
 * 归心字段清洗：空串/纯空白/`?` 一律视为「解析不到」→ 返回 undefined，由调用方填
 * `未知·<id 前 8 位>`。这一层集中处理，避免每个字段各写一遍判断。
 */
function cleanLabel(v: string | undefined): string | undefined {
	if (typeof v !== "string") return undefined;
	const t = v.trim();
	if (!t || t === "?") return undefined;
	return t;
}

export interface WatchdogState {
	/** key = `${kind}:${originSessionId}:${tabSessionId || tabLabel}` → 上次告警时间。 */
	lastAlertAt: Record<string, string>;
	/** 全局最近一次告警时间（护栏 18 全局最小唤醒间隔）。 */
	lastGlobalAlertAt?: string;
	/** ⑨ 交付唤起去重：deliveryId → 上次唤起 ISO（新账敲一次；旧账永不重敲）。 */
	anomalyOnce?: Record<string, string>;
	/** 催办已发指纹（2026-11-11 催办兜底）：同事件终身催办一次。 */
	urgedOnce?: Record<string, string>;
	/** 异常已首报指纹（看板推送口径 v2 · S6）：异常由 watchdog 直接推送异常信息
	 *  本身（类型+tab+证据+发现时间），同一指纹只报一次；与催办（urgedOnce）
	 *  独立——首报→催办是同一事件的两个阶段。 */
	reported?: Record<string, string>;
	/** abn-turn-end 去重（绑定 turnId/entryId）：同一异常回合终身只报一次，
	 *  后续 tick 重评不再发（状态由调用方持久化，本模块纯更新）。 */
	abnTurnAlerted?: Record<string, string>;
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
 *  亲自接管建议；其余信号不带。
 *  逐层归心（补录四十）：每条信号带**收件人一行**——解析到 PM就报是谁，
 *  解析不到就如实标注「收件人未解析」（不用 `?`）。 */
export function formatAlert(originProject: string, signals: (WatchSignal & { eventId?: string })[]): string {
	const lines = signals.map((s) => {
		const base = `- [${s.kind}]${s.eventId ? ` {event ${s.eventId}}` : ""} ${s.detail}`;
		return `${base}\n${kvLine(s)}\n  ${recipientLine(s.recipient)}`;
	});
	return [
		`[watchdog] ${originProject} 的 tab 出现 ${signals.length} 个异常信号（确定性轮询，未做任何处置，请判断）：`,
		...lines,
		"（处理完请用 watchdog_events 工具把每条 event 标注为 real（真问题）或 false-alarm（虚惊），供阈值校准）",
	].join("\n");
}

/**
 * 归心字段的机械可解析行（补录四十六）：`key=value` 制表风格，供人读也供程序抠。
 * 四个字段恒出现（解析不到即 `未知·<deliveryId 前 8 位>`），**不用 `?`、不留空**。
 * 格式固定为 `  tab=<label> · project=<project> · delivery=<id> · sender=<label> · session=<sid>`，
 * 缺省值也占位（宁可显示"未知·ab12cd34"也不要读者去猜）。
 */
export function kvLine(s: WatchSignal): string {
	const parts = [
		`tab=${s.tabLabel}`,
		`project=${s.tabProject}`,
		...(s.deliveryId ? [`delivery=${s.deliveryId}`] : []),
		...(s.sender ? [`sender=${s.sender}`] : []),
		...(s.tabSessionId ? [`session=${s.tabSessionId}`] : []),
	];
	return `  ${parts.join(" · ")}`;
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
	/** 关联投递 id（out-stuck 有；补录四十六：事件面同样机械可解析）。 */
	deliveryId?: string;
	/** 发方标签（out-stuck 有；补录四十六）。 */
	sender?: string;
	/** 收方 tab 会话 id（out-stuck 有；告警本身即可定位会话文件）。 */
	tabSessionId?: string;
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
		// 补录四十六：归心字段随事件持久化（事故后可从 events.json 反查是哪条下行/哪个会话）
		...(s.deliveryId ? { deliveryId: s.deliveryId } : {}),
		...(s.sender ? { sender: s.sender } : {}),
		...(s.tabSessionId ? { tabSessionId: s.tabSessionId } : {}),
		detail: s.detail,
		at: s.at || new Date().toISOString(),
	}));
	return { events: [...events, ...created].slice(-maxEvents), created };
}

/** 批量标注逐条结果：annotated=本次落标；already=本就已是该判定（幂等跳过）；not-found=id 不存在。 */
export type AnnotateStatus = "annotated" | "already" | "not-found";
export interface BatchAnnotateResult {
	id: string;
	status: AnnotateStatus;
}

/** 批量标注显式 id 列表（逐条幂等：同值重标不变；改判更新 verdictAt）。 */
export function annotateEventsByIds(
	events: WatchdogEvent[],
	ids: string[],
	verdict: Verdict,
	at = new Date().toISOString(),
): { events: WatchdogEvent[]; results: BatchAnnotateResult[] } {
	let next = events;
	const results = ids.map((id): BatchAnnotateResult => {
		const hit = next.find((e) => e.id === id);
		if (!hit) return { id, status: "not-found" };
		if (hit.verdict === verdict && hit.verdictAt) return { id, status: "already" };
		next = next.map((e) => (e.id === id ? { ...e, verdict, verdictAt: at } : e));
		return { id, status: "annotated" };
	});
	return { events: next, results };
}

/**
 * 批量标注某 kind 的全部 **pending（未标注）** 事件。防误伤：只动尚未标注的，
 * 已有判定（含改判需求）一律跳过——改判走显式 id 路径，不允许按 kind 一把梭覆盖。
 */
export function annotatePendingByKind(
	events: WatchdogEvent[],
	kind: SignalKind,
	verdict: Verdict,
	at = new Date().toISOString(),
): { events: WatchdogEvent[]; annotated: string[] } {
	let changed = false;
	const annotated: string[] = [];
	const next = events.map((e) => {
		if (e.kind !== kind || e.verdict) return e;
		changed = true;
		annotated.push(e.id);
		return { ...e, verdict, verdictAt: at };
	});
	return { events: changed ? next : events, annotated };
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
