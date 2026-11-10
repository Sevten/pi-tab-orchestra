/**
 * board — 工程看板（确定性 tab 生命周期台账，零 LLM）。
 *
 * 目标：上下文压缩把对话历史清掉之后，管家仍然知道「派出过哪些 tab、
 * 哪些在跑、哪些已回执及结论、哪些已自退」。看板数据全部来自确定性来源
 * ——会话条目里的回执/自退/提问卡片与状态快照——渲染是纯字符串拼接，
 * 不经过任何模型。
 *
 * 数据来源（全部可在会话条目/快照文件里机械识别）：
 * - 回执：mailbox 投递注入的 user 消息，抬头 `[report from tab LABEL (PROJECT)]`；
 * - 自退：tab-tombstone 自定义卡片（questions.ts）；
 * - 提问/送达：tab-question / tab-relay 卡片（只影响 open items 计数）；
 * - 在跑：本机状态快照（snapshot.ts，dispatched=true）。
 *
 * 本模块只做纯逻辑（解析、台账合并、TTL 清理、渲染）；pi API 的接线在
 * board.ts，便于单测。
 */

/* ------------------------------------------------------------------ */
/* 数据形状                                                            */
/* ------------------------------------------------------------------ */

export type TabStatus =
	| "running"
	| "reported"
	| "exited"
	| "closed"
	| "dead-inferred"
	| "orphan-snapshot";

/** 笔记过期阈值：detail 视图提示「可能过期」（补录十七）。 */
export const NOTE_STALE_MS = 7 * 24 * 3600 * 1000;

/** 笔记是否已过期（>7 天未更新）——纯展示提示，不参与任何机械判断。 */
export function noteStale(noteUpdatedAt: string | undefined, nowMs: number): boolean {
	const t = Date.parse(noteUpdatedAt ?? "");
	return Number.isFinite(t) && nowMs - t > NOTE_STALE_MS;
}

import type { TabDispositions, DeliveryRecord } from "./dispositions.ts";
import type { OwnershipSummary } from "./reconcile-core.ts";
import type { BoardFiveState } from "./projection.ts";
import { stateCounts, stateCountsLine } from "./projection.ts";

/** P3b 承诺清单：等待方（分组序 = 等你 → 等我 → 等 tab）。 */
export type WaitingParty = "等你" | "等我" | "等tab";

/** 看板上一行 = 一个 tab 的生命周期记录。 */
export interface TabRecord {
	/** 展示标签（如 api-1a2b3c4d），也是台账 key（报告文本里没有 sessionId）。 */
	label: string;
	/** 项目名（cwd basename）。 */
	project: string;
	/** 生命周期状态：在跑 / 已回执 / 已自退。 */
	status: TabStatus;
	/** 最近一次回执的 outcome 原文（RETURN REPORT 骨架的 Outcome 行）。 */
	outcome?: string;
	/** 最近一次回执的 Changes 行。 */
	changes?: string;
	/** 最近一次回执的 Open items 行。 */
	openItems?: string;
	/** 最近一次事件时间（ISO）。 */
	lastAt: string;
	/** 自退时间（status = exited 时有）。 */
	exitedAt?: string;
	/** 回执来源（补录九）：tab 自报（return_project，缺省）vs 机械收割。 */
	source?: "tab" | "harvest";
	/** 未答问题数（tab-question 减去已送达的 tab-relay）。 */
	pendingQuestions?: number;
	/** origin 侧关闭（tab_close，2026-11-08 处置面）：谁、为何、何时。 */
	closedAt?: string;
	closedBy?: string;
	closedReason?: string;
	/** GC 对账（补录十七）：相位=running 但窗口消亡且无存活进程时的推断标记。
	 *  行保留（审计/portfolio 复盘），只是不计入「在跑」。 */
	deadAt?: string;
	deadReason?: string;
	/** 快照无主标注（补录十九）：渲染时归属判定无持有者的快照行。仅内存视图，
	 *  不入盘台账；不计「在跑」，行保留可排查。窗口回归自动恢复 running。 */
	orphanAt?: string;
	orphanReason?: string;
	/** 自由笔记（补录十七）：每 tab 一条覆盖写，纯存原文；扩展不加工、
	 *  不参与机械判断、不影响相位与计数；仅看板 --detail 显示。 */
	note?: string;
	noteUpdatedAt?: string;
	noteAuthor?: string;
	/** 在跑统计（快照合并所得，不入盘真源语义——渲染增强字段）。 */
	live?: LiveStat;
	/** §6 处置统计（补录十七：delivery-ledger 合并所得，渲染增强字段）。 */
	deliveries?: TabDispositions;
	/** P3b 承诺清单：任务一句话（事件层 goal 投影；提取失败留空，展示回退 tab 名）。 */
	goal?: string;
	/** P3b 承诺清单：首个生命周期事件时间（spawn/adopt/reopen at）。 */
	startedAt?: string;
	/** P3b 承诺清单：等待方 + 起算时刻（collectRecords 由投影/处置账本推导）。 */
	waitingParty?: WaitingParty;
	waitingSince?: string;
	/** 来源判定（补录十一）：派遣（有任务欠回执，可催可纠）vs 自有（用户手开/
	 *  tab_reopen 摆回，只观察不插手）。快照 dispatched=true 时置位，随台账持久化；
	 *  无快照且台账无记录的缺省自有（保守）。 */
	dispatched?: boolean;
}

/**
 * 快照侧可得的在跑统计（补录二行格式：相位/轮次/时长/ctx%/最近动作/模型）。
 * 全部可选：旧快照/已结束 tab 无快照时逐项缺省，渲染端逐项跳过。
 */
export interface LiveStat {
	phase?: string;
	turns?: number;
	startedAt?: string;
	ctxPercent?: number | null;
	lastAction?: string;
	model?: string;
	/** 模型调用错误风暴连击数（补录四：快照自报，状态牌可见）。 */
	errStreak?: number;
	/** 错误原文（截断）+ 起始时间。 */
	lastError?: { message: string; at: string };
}

/** 持久化台账（每 origin 会话一份 JSON）。 */
export interface BoardLedger {
	v: number;
	updatedAt: string;
	tabs: Record<string, TabRecord>;
}

export const BOARD_LEDGER_VERSION = 1;

/* ------------------------------------------------------------------ */
/* 回执文本解析                                                        */
/* ------------------------------------------------------------------ */

export const REPORT_PREFIX = "[report from tab ";
/** 机械收割信封头（补录九，harvest.ts 生成）——extractTabRecords 同样识别，
 *  相位落 reported（source=harvest），与 tab 自报同一取数管线。 */
export const HARVEST_PREFIX = "[harvest from tab ";

/** 解析机械收割信封：抬头行 + meta 行 + 抓取到的回复正文。Outcome 取正文
 *  首个非空行（单行）；无 Outcome/Changes/Open items 骨架小节。 */
export function parseHarvestMessage(text: string, fallbackAt = ""): (Omit<TabRecord, "status"> & { source: "harvest" }) | null {
	if (!text.startsWith(HARVEST_PREFIX)) return null;
	const nl = text.indexOf("]\n");
	const head = nl >= 0 ? text.slice(0, nl + 1) : text;
	const m = head.match(/^\[harvest from tab (\S+) \(([^\]]*)\)\]$/);
	if (!m) return null;
	const body = nl >= 0 ? text.slice(nl + 2) : "";
	// 首行为 meta 行（相位/commit/时间戳/来源），Outcome 取其后首个非空行
	const outcome = body.split("\n").slice(1).map((l) => l.trim()).find(Boolean);
	return {
		label: m[1],
		project: m[2],
		source: "harvest",
		outcome: outcome ? outcome.replace(/\s+/g, " ").trim() : undefined,
		lastAt: fallbackAt,
	};
}

/** 解析回执注入消息：抬头行 + RETURN REPORT 骨架的 Outcome/Changes/Open items。 */
export function parseReportMessage(text: string, fallbackAt = ""): Omit<TabRecord, "status"> | null {
	if (!text.startsWith(REPORT_PREFIX)) return null;
	const nl = text.indexOf("]\n");
	const head = nl >= 0 ? text.slice(0, nl + 1) : text;
	const m = head.match(/^\[report from tab (\S+) \(([^\]]*)\)\]$/);
	if (!m) return null;
	const body = nl >= 0 ? text.slice(nl + 2) : "";
	return {
		label: m[1],
		project: m[2],
		outcome: grabSection(body, "Outcome") ?? undefined,
		changes: grabSection(body, "Changes") ?? undefined,
		openItems: openItemsOf(body),
		lastAt: fallbackAt,
	};
}

/** 取骨架小节的首行（`Outcome: ...`；其余行忽略——看板只要一行结论）。 */
function grabSection(body: string, name: string): string | null {
	const m = body.match(new RegExp(`^${name}\\s*[:：][ \\t]*(.+)$`, "m"));
	return m ? m[1].trim() : null;
}

/** Open items 提取 + 占位归一化："无/none/无。备注：…"类归一化为空（不算挂账）。 */
function openItemsOf(body: string): string | undefined {
	const v = grabSection(body, "Open items");
	return v && !PLACEHOLDER_DEBT_RE.test(v.trim()) ? v : undefined;
}

/* ------------------------------------------------------------------ */
/* 会话条目提取                                                        */
/* ------------------------------------------------------------------ */

/**
 * 扫描会话条目（SessionEntry 形状，defensive：坏/旧条目直接忽略），按时间
 * 顺序合并出每个 tab 的最新生命周期记录。
 */
export function extractTabRecords(entries: unknown[]): TabRecord[] {
	const byLabel = new Map<string, TabRecord>();
	const questions = new Map<string, Set<number>>(); // label -> 提问编号 n
	const relays = new Set<number>(); // 已送达的提问编号
	const touch = (label: string, patch: Partial<TabRecord> & { project?: string; dispatched?: boolean }, at: string) => {
		const prev = byLabel.get(label);
		byLabel.set(label, {
			label,
			project: patch.project ?? prev?.project ?? "",
			status: patch.status ?? prev?.status ?? "running",
			outcome: patch.outcome ?? prev?.outcome,
			changes: patch.changes ?? prev?.changes,
			openItems: patch.openItems ?? prev?.openItems,
			source: patch.source ?? prev?.source,
			dispatched: patch.dispatched ?? prev?.dispatched,
			lastAt: at || prev?.lastAt || "",
			exitedAt: patch.exitedAt ?? prev?.exitedAt,
		});
	};

	for (const raw of entries) {
		const e = raw as { type?: string; customType?: string; details?: unknown; message?: { role?: string; content?: unknown } };
		if (e?.type === "custom_message") {
			const d = e.details as Record<string, unknown> | undefined;
			if (e.customType === "tab-tombstone" && d) {
				const label = typeof d.tabLabel === "string" ? d.tabLabel : null;
				if (label) {
					touch(label, {
						status: "exited",
						exitedAt: typeof d.exitedAt === "string" ? d.exitedAt : undefined,
					}, typeof d.exitedAt === "string" ? d.exitedAt : "");
				}
			} else if (e.customType === "tab-question" && d) {
				const label = typeof d.tabLabel === "string" ? d.tabLabel : null;
				if (label && typeof d.n === "number") {
					if (!questions.has(label)) questions.set(label, new Set());
					questions.get(label)!.add(d.n);
					touch(label, { project: typeof d.tabProject === "string" ? d.tabProject : undefined }, typeof d.at === "string" ? d.at : "");
				}
			} else if (e.customType === "tab-relay" && d) {
				if (typeof d.n === "number" && d.delivered === true) relays.add(d.n);
			}
			continue;
		}
		if (e?.type === "message" && e.message?.role === "user") {
			const text = userText(e.message.content);
			if (!text) continue;
			// 老化需要事件时间：条目 timestamp > 消息内 timestamp > 空（空则保守不老化）
			const ts =
				(raw as { timestamp?: string }).timestamp ??
				(e.message as { timestamp?: string }).timestamp ??
				"";
			const parsed = parseReportMessage(text, ts);
			if (parsed) {
				touch(parsed.label, {
					project: parsed.project,
					status: "reported",
					outcome: parsed.outcome,
					changes: parsed.changes,
					openItems: parsed.openItems,
					source: "tab",
				}, parsed.lastAt);
				continue;
			}
			// 补录九：机械收割信封——相位落 reported（source=harvest），与 tab
			// 自报同一管线；时间线在 tombstone 卡片之后，touch 后写覆盖 exited。
			const harvested = parseHarvestMessage(text, ts);
			if (harvested) {
				touch(harvested.label, {
					project: harvested.project,
					status: "reported",
					outcome: harvested.outcome,
					source: "harvest",
				}, harvested.lastAt);
			}
		}
	}

	// 未答问题数：tab-question 减去已送达的 tab-relay（按提问编号 n 配对，
	// 同 rebuildPending 思路）。修复（2026-11-08）：本会话出现过该 tab 提问的，
	// 一律显式写回计数（含 0）——旧版只在 pending>0 时写，台账里已答/已自退
	// tab 的旧计数永远覆盖不掉，看板永久显示"未答×1"（实证：board-dev）。
	// tab 已自退则问题已随 tombstone 撤销（board.removeByTabSession），归零。
	for (const [label, ns] of questions) {
		const rec = byLabel.get(label);
		if (!rec) continue;
		rec.pendingQuestions = rec.status === "exited" ? 0 : [...ns].filter((n) => !relays.has(n)).length;
	}
	return [...byLabel.values()];
}

/** user 消息 content 的纯文本（string 或 TextContent[] 两形态都容）。 */
function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((c) => (c && typeof c === "object" && (c as { type?: string }).type === "text" ? String((c as { text?: unknown }).text ?? "") : ""))
			.join("\n");
	}
	return "";
}

/* ------------------------------------------------------------------ */
/* 台账合并 + TTL                                                      */
/* ------------------------------------------------------------------ */

/**
 * 把快照（在跑的 tab）合并进记录：快照有、台账没有 → running 占位。
 * 新鲜度过滤（DESIGN 压缩骨架节已知待修①）：lastEventAt 早于 freshCutoffMs
 * 的快照视为残留（/tmp 冒烟场地等），不记“在跑”；台账已有记录的 tab
 * 以台账为准，快照不复活。
 */
export function mergeSnapshots(
	records: TabRecord[],
	snapshots: { label: string; project: string; phase: string; lastEventAt?: string; turns?: number; startedAt?: string; ctxPercent?: number | null; lastAction?: string; model?: string; errStreak?: number; lastError?: { message: string; at: string }; dispatched?: boolean }[],
	opts?: { now?: number; freshCutoffMs?: number },
): TabRecord[] {
	const now = opts?.now ?? Date.now();
	const freshMs = opts?.freshCutoffMs ?? 30 * 60 * 1000;
	const out = records.map((r) => ({ ...r }));
	const byLabel = new Map(out.map((r) => [r.label, r]));
	for (const s of snapshots) {
		const stat: LiveStat = {
			...(s.phase ? { phase: s.phase } : {}),
			...(typeof s.turns === "number" ? { turns: s.turns } : {}),
			...(s.startedAt ? { startedAt: s.startedAt } : {}),
			...(s.ctxPercent !== undefined ? { ctxPercent: s.ctxPercent } : {}),
			...(s.lastAction ? { lastAction: s.lastAction } : {}),
			...(s.model ? { model: s.model } : {}),
			...(s.errStreak ? { errStreak: s.errStreak } : {}),
			...(s.lastError ? { lastError: s.lastError } : {}),
		};
		const rec = byLabel.get(s.label);
		if (rec) {
			// 已有记录：台账相位为准，快照只补在跑统计（渲染增强）+ 来源判定
			rec.live = Object.keys(stat).length ? stat : undefined;
			if (s.dispatched) rec.dispatched = true;
			continue;
		}
		const at = Date.parse(s.lastEventAt ?? "");
		if (!Number.isFinite(at) || now - at > freshMs) continue; // 无时间戳=未知来源，保守跳过
		const fresh: TabRecord = { label: s.label, project: s.project, status: "running", lastAt: "", ...(s.dispatched ? { dispatched: true } : {}) };
		if (Object.keys(stat).length) fresh.live = stat;
		out.push(fresh);
		byLabel.set(s.label, fresh);
	}
	return out;
}

/** 空台账。 */
export function emptyLedger(now: string): BoardLedger {
	return { v: BOARD_LEDGER_VERSION, updatedAt: now, tabs: {} };
}

/** 合并提取结果进台账（新事件覆盖旧状态）。 */
export function mergeIntoLedger(ledger: BoardLedger, records: TabRecord[], now: string): BoardLedger {
	for (const r of records) ledger.tabs[r.label] = { ...(ledger.tabs[r.label] ?? {}), ...r };
	ledger.updatedAt = now;
	return ledger;
}

/** TTL 清理：lastAt（缺则 updatedAt）早于 ttl 的 tab 记录移除，防台账无限堆积。 */
export function pruneLedger(ledger: BoardLedger, ttlMs: number, now: number): BoardLedger {
	for (const [label, rec] of Object.entries(ledger.tabs)) {
		const t = Date.parse(rec.lastAt || ledger.updatedAt);
		if (Number.isFinite(t) && now - t > ttlMs) delete ledger.tabs[label];
	}
	return ledger;
}

/* ------------------------------------------------------------------ */
/* 渲染（零 LLM：纯字符串拼接）                                        */
/* ------------------------------------------------------------------ */

const STATUS_TEXT: Record<TabStatus, string> = {
	running: "在跑",
	reported: "已回执",
	exited: "已自退",
	closed: "已关闭",
	"dead-inferred": "已消亡(推断)",
	"orphan-snapshot": "快照(无主)",
};

/** 老化近窗 env（小时）：已结 tab 计数行的统计窗，默认 7d=168h（补录二「近 7 天 N 单已结」）。 */
export const BOARD_RECENT_ENV_VAR = "PI_PPS_BOARD_RECENT_H";
export const BOARD_RECENT_DEFAULT_H = 168;

/** 维护压缩失败重试窗 env（分钟），默认 10。 */
export const COMPACT_RETRY_ENV_VAR = "PI_PPS_COMPACT_RETRY_MIN";
export const COMPACT_RETRY_DEFAULT_MIN = 10;

export function resolveCompactRetryMs(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[COMPACT_RETRY_ENV_VAR]);
	return Number.isFinite(n) && n >= 0 ? n * 60000 : COMPACT_RETRY_DEFAULT_MIN * 60000;
}

export function resolveRecentWindowMs(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[BOARD_RECENT_ENV_VAR]);
	return Number.isFinite(n) && n > 0 ? n * 3600000 : BOARD_RECENT_DEFAULT_H * 3600000;
}

/**
 * 占位文本判定（补录六放宽，▲2026-11-08）：none/无/没有 开头即占位——括号注解
 * （如「无（已全部处置）」「none (nothing pending)」）与句读、备注尾注一并忽略；
 * 真挂账（如"6 条建议"）不以此开头，不误伤。误伤案例史：hubs-git-init 的
 * openItems="无。备注：…"字面非空，曾被豁免永久常驻。
 */
const PLACEHOLDER_DEBT_RE =
	/^(?:无挂账|没有挂账|无|没有|none|n\/a)(?:\s*[（(][^）)]*[）)])*(?:[\s。．.;，,！!？?].*)?$/i;

export function isPlaceholderDebt(v: string | undefined | null): boolean {
	if (!v) return true;
	return PLACEHOLDER_DEBT_RE.test(v.trim());
}

/**
 * 老化判定（补录二收敛后的口径）：明细行只保留在跑 + 带挂账/未答者（老化豁免
 * 延伸——欠账不随时间消失）；已结束且无挂账无未答者一律入计数行，不再分近窗
 * 全文/超窗折叠两档。挂账/未答为占位文本（"无"类）视同空，不豁免。
 */
export function isAged(r: TabRecord, nowMs: number, recentWindowMs: number): boolean {
	void nowMs;
	void recentWindowMs;
	if (r.status === "running" || r.status === "orphan-snapshot") return false;
	return isPlaceholderDebt(r.openItems) && (r.pendingQuestions ?? 0) === 0;
}

/** 时长 age 的人读格式：分/小时（一位小数）/天。 */
export function fmtDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "?";
	const m = ms / 60000;
	if (m < 60) return `${Math.max(1, Math.round(m))}m`;
	const h = m / 60;
	if (h < 48) return `${h.toFixed(1)}h`;
	return `${Math.round(h / 24)}d`;
}

/**
 * 五态判定（BOARD-EVENTS-UNIFY §5 拍板，行级）：互斥取最高优先——
 * 在跑（存活核对）> 待答（提问未 ack）> 异常 > 挂账 > 已结束。
 * 在跑最优先是 §11-5 一致性验收的硬约束：在跑数必须恒等于 tmux 实际存活窗口数。
 * 快照(无主)（补录十九）不计在跑，归入异常（归属核对异常，可见可排查）。
 */
export function fiveStateOf(r: TabRecord): BoardFiveState {
	if (r.status === "running") return "在跑";
	if (r.status === "orphan-snapshot") return "异常";
	if ((r.pendingQuestions ?? 0) > 0) return "待答";
	if ((r.live?.errStreak ?? 0) > 0) return "异常";
	const d = r.deliveries;
	if ((d && (d.debt > 0 || d.followUp > 0 || d.stalePending > 0)) || !isPlaceholderDebt(r.openItems)) return "挂账";
	return "已结束";
}

/**
 * 门铃计数（BOARD-EVENTS-UNIFY §8 拍板后的浓缩格式）：单行五态总计
 * `在跑 N · 待答 N · 异常 N · 挂账 N`。只在状态迁移时贴尾追加一行
 * （countsKey 判变），明细由 tab_board/portfolio 拉取——周期性整表推送不存在。
 */
export function countsLine(records: TabRecord[]): string {
	return `[tab 计数] ${stateCountsLine(records.map(fiveStateOf))}（明细 tab_board / portfolio）`;
}

/** 计数判变键（补录八）：仅三元组，计数没变 = 键不变 = 不产生任何注入/改写。 */
export function countsKey(records: TabRecord[]): string {
	let debt = 0, flag = 0;
	for (const r of records) {
		if (!isPlaceholderDebt(r.openItems)) debt++;
		if ((r.pendingQuestions ?? 0) > 0) flag++;
	}
	return `${records.filter((r) => r.status === "running").length}|${debt}|${flag}`;
}

/** 单行在跑统计段逐项值（补录十一表格列取数）：缺省 — 由拼接处填。 */
function liveCols(live: LiveStat | undefined, nowMs: number): { turns: string; age: string; ctx: string; lastAction: string; model: string } {
	if (!live) return { turns: "—", age: "—", ctx: "—", lastAction: "—", model: "—" };
	const started = Date.parse(live.startedAt ?? "");
	return {
		turns: typeof live.turns === "number" ? `${live.turns}轮` : "—",
		age: Number.isFinite(started) ? fmtDuration(nowMs - started) : "—",
		ctx: typeof live.ctxPercent === "number" ? `${Math.round(live.ctxPercent * 100)}%` : "—",
		lastAction: live.lastAction ? oneLineN(live.lastAction, 24) : "—",
		model: live.model ?? "—",
	};
}

/** 要点列（补录十一）：优先未答 > 真挂账 > 回执结论/关闭/自退摘要，≤60 字。 */
function gistOf(r: TabRecord): string {
	const err = r.live?.errStreak && r.live.errStreak > 0 ? `⚠err×${r.live.errStreak} ` : "";
	let gist: string;
	if ((r.pendingQuestions ?? 0) > 0) {
		gist = `未答×${r.pendingQuestions}` + (!isPlaceholderDebt(r.openItems) ? ` ${oneLineN(r.openItems!, 40)}` : "");
	} else if (!isPlaceholderDebt(r.openItems)) {
		gist = oneLineN(r.openItems!, 60);
	} else if (r.status === "reported" && r.outcome) {
		gist = oneLineN(r.outcome, 60);
	} else if (r.status === "closed") {
		gist = oneLineN(`关闭：${r.closedReason ?? r.closedBy ?? "?"}`, 60);
	} else if (r.status === "exited" && r.exitedAt) {
		gist = oneLineN(`自退 ${r.exitedAt}`, 60);
	} else if (r.status === "dead-inferred") {
		gist = oneLineN(`消亡推断：${r.deadReason ?? "?"}`, 60);
	} else if (r.status === "orphan-snapshot") {
		gist = oneLineN(`无主快照：${r.orphanReason ?? "?"}`, 60);
	} else {
		gist = "—";
	}
	return err + gist;
}

/** 明细行排序（补录十一：排序体现紧急度）——待答 > 在跑 > 欠账 > 其余。 */
function urgencyRank(r: TabRecord): number {
	if ((r.pendingQuestions ?? 0) > 0) return 0;
	if (r.status === "running") return 1;
	if (r.status === "orphan-snapshot") return 1; // 无主快照行保留可见（排查用），紧随在跑
	if (!isPlaceholderDebt(r.openItems)) return 2;
	return 3;
}

/** 处置列取数（补录十七）：待处置×N（⏰=超24h标红提示）·欠×N·追×N；无则 —。 */
function dispositionCol(d: TabDispositions | undefined): string {
	if (!d) return "—";
	const parts: string[] = [];
	if (d.pending > 0) parts.push(`${d.stalePending > 0 ? "⏰" : ""}待处置×${d.pending}`);
	if (d.debt > 0) parts.push(`欠账×${d.debt}`);
	if (d.followUp > 0) parts.push(`追问×${d.followUp}`);
	return parts.length ? parts.join("·") : "—";
}

/**
 * §6 --debt 筛选取数：只看待处置/有欠账/需追问（补录十七拍板）。
 */
export function hasDispositionDebt(r: TabRecord): boolean {
	const d = r.deliveries;
	return Boolean(d && (d.pending > 0 || d.debt > 0 || d.followUp > 0));
}

/* ------------------------------------------------------------------ */
/* 承诺清单（BOARD-EVENTS-UNIFY §12 P3b）：默认值班视图                  */
/* ------------------------------------------------------------------ */

/** 等待方分组序（等你 → 等我 → 等 tab）。 */
export const WAITING_ORDER: readonly WaitingParty[] = ["等你", "等我", "等tab"];

/** 等待方 → 下一步提示（机械文案，零 LLM）。 */
const WAITING_HINT: Record<WaitingParty, string> = {
	"等你": "tab_ack 处置或回答提问",
	"等我": "tab_ack 处置投递",
	"等tab": "等回执/中间叙述（tab_board --detail 查看）",
};

/**
 * 等待方推导（P3b 拍板）：在跑 → 等 tab；投递未消费（待处置）→ 等我；
 * 提问未答 / 处置=需追问 / 挂账项指向用户（有欠账）→ 等你；已结无未决 →
 * 不进默认视图（undefined）。互斥取最高优先（等你 > 等我 > 等 tab）——
 * 在跑但有未答提问的 tab 置顶等用户，而不是沉在等 tab 组里被淹没。
 * 起算时刻：等你/等我 = 最早一笔未决投递 settledAt；等 tab = startedAt
 * （缺省回退 lastAt）；记录等待方已由投影叠加时直接采信（waitingSince）。
 */
export function waitingOf(r: TabRecord): { party: WaitingParty; since: string } | undefined {
	if (r.waitingParty) return { party: r.waitingParty, since: r.waitingSince ?? r.lastAt };
	const d = r.deliveries;
	const hasQ = (r.pendingQuestions ?? 0) > 0;
	const hasFollow = Boolean(d && d.followUp > 0);
	const hasDebt = Boolean(d && d.debt > 0) || !isPlaceholderDebt(r.openItems); // 挂账项（回执 Open items/欠账）指向用户
	const hasPending = Boolean(d && d.pending > 0);
	if (hasQ || hasFollow || hasDebt) return { party: "等你", since: r.lastAt };
	if (hasPending) return { party: "等我", since: r.lastAt };
	if (r.status === "running" || r.status === "orphan-snapshot") return { party: "等tab", since: r.startedAt ?? r.lastAt };
	return undefined;
}

/** 承诺清单行：单名 | goal | 状态 | 等待方 | 已等 | 下一步。 */
function commitmentRow(r: TabRecord, w: { party: WaitingParty; since: string }, nowMs: number): string {
	const sinceMs = Date.parse(w.since);
	const waited = Number.isFinite(sinceMs) && sinceMs > 0 ? fmtDuration(Math.max(0, nowMs - sinceMs)) : "—";
	const goal = r.goal ? oneLineN(r.goal, 60) : `${r.label}（goal 未提取）`;
	return [`${r.label} (${r.project || "?"})`, goal, STATUS_TEXT[r.status], w.party, waited, WAITING_HINT[w.party]].join(" | ");
}

/**
 * 承诺清单渲染（P3b 默认值班视图）：只列未结承诺（在跑/待处置/欠账/提问未答），
 * 按等待方分组（等你 → 等我 → 等 tab），组内按已等时长降序（最早未决在最上）。
 * 已结单不进默认视图；--all 普查视图照旧全量（renderBoard collapse:false）。
 */
export function renderCommitments(
	records: TabRecord[],
	opts?: { now?: string; nowMs?: number; ownership?: OwnershipSummary; projectionDegraded?: string },
): string {
	const nowMs = opts?.nowMs ?? Date.now();
	const groups = new Map<WaitingParty, { r: TabRecord; w: { party: WaitingParty; since: string } }[]>();
	for (const r of records) {
		const w = waitingOf(r);
		if (!w) continue; // 已结：不进默认视图
		const list = groups.get(w.party) ?? [];
		list.push({ r, w });
		groups.set(w.party, list);
	}
	const total = [...groups.values()].reduce((n, l) => n + l.length, 0);
	const head =
		`[承诺清单] 未结 ${total}：等你 ${(groups.get("等你") ?? []).length} · 等我 ${(groups.get("等我") ?? []).length} · 等 tab ${(groups.get("等tab") ?? []).length}` +
		(opts?.now ? ` · @ ${opts.now}` : "") +
		"（已结单不列；全量 /tab-board --all，结构化 /portfolio）";
	const lines: string[] = [head];
	if (total === 0) return lines.join("\n");
	for (const party of WAITING_ORDER) {
		const list = groups.get(party);
		if (!list?.length) continue;
		list.sort((a, b) => {
			const sa = Date.parse(a.w.since) || 0;
			const sb = Date.parse(b.w.since) || 0;
			return sa - sb; // 最早未决在前 = 已等最久降序
		});
		lines.push(`—— ${party}（${list.length}）——`);
		for (const { r, w } of list) lines.push(commitmentRow(r, w, nowMs));
	}
	// 页脚与全量看板同口径：归属构成 / 降级标注 / 五态总计
	if (opts?.ownership) {
		const o = opts.ownership;
		lines.push(
			o.available
				? `存活核对：在跑 ${records.filter((r) => r.status === "running").length} = 窗口持有 ${o.window} + 快照活跃 ${o.fresh}${o.unknown > 0 ? ` + 未判定 ${o.unknown}（保守计在跑）` : ""} · 无主快照 ${o.orphaned}（不计在跑）`
				: `存活核对不可用（tmux 不可用；在跑计数保守沿用，未做归属判定）`,
		);
	}
	if (opts?.projectionDegraded) lines.push(`事件投影不可用（${opts.projectionDegraded}）：读数回退旧台账口径，未虚计`);
	lines.push(`五态总计：${stateCountsLine(records.map(fiveStateOf))}`);
	return lines.join("\n");
}

/**
 * 门铃行带名（P3b）：五态计数判变贴尾时附变化单名，如
 * `在跑 2→3（+label）· 挂账 16→12（-a,-b,-c,-d）`。判变语义不变：数字没变
 * （且 prev 给出）零标注；prev 缺省（首次推送/压缩后冻结锚定）只报纯计数。
 */
export function countsDeltaLine(records: TabRecord[], prev?: Map<string, BoardFiveState>): string {
	const states = records.map(fiveStateOf);
	const cur = new Map<string, BoardFiveState>(records.map((r, i) => [r.label, states[i]]));
	const c = stateCounts(states);
	const seg = (name: string, n: number, key: BoardFiveState): string => {
		if (!prev) return `${name} ${n}`;
		let before = 0;
		for (const s of prev.values()) if (s === key) before++;
		if (before === n) return `${name} ${n}`;
		const nowLabels = records.filter((_, i) => states[i] === key).map((r) => r.label);
		const added: string[] = [];
		const removed: string[] = [];
		for (const l of nowLabels) if (prev.get(l) !== key) added.push(l);
		for (const [l, s] of prev) if (s === key && cur.get(l) !== key) removed.push(l);
		const cap = (arr: string[]) => (arr.length > 4 ? [...arr.slice(0, 4), "…"] : arr);
		const delta = [...cap(added).map((l) => `+${l}`), ...cap(removed).map((l) => `-${l}`)].join(",");
		return `${name} ${before}→${n}${delta ? `（${delta}）` : ""}`;
	};
	return `[tab 计数] ${seg("在跑", c.running, "在跑")} · ${seg("待答", c.pending, "待答")} · ${seg("异常", c.anomaly, "异常")} · ${seg("挂账", c.debt, "挂账")}（明细 tab_board / portfolio）`;
}

/**
 * 渲染看板文本（补录十一·统一表格化）：一张表、全表同 schema，不再分两种版式。
 * 列序固定并带一行表头：名称(项目)|相位|轮次|运行龄|上下文水位|最近工具|模型|来源|处置|要点；
 * 缺值填 —（要么全有、要么整行折进计数）。已结束行照排轮次/龄/ctx%（可 adopt
 * 续话时的恢复依据）。相位只有 4 值；来源只分 派遣/自有 两值。图例取消，
 * 含义由表头承担。排序体现紧急度：待答 > 在跑 > 欠账 > 其余。
 * 补录十七：新增「处置」列（§6 处置台账：待处置（⏰=超24h标红提示，仅提示不自动
 * 处置）/欠账/追问计数）；opts.debtOnly = --debt 筛选（只看待处置/有欠账/需追问）。
 *
 * 折叠口径沿用补录二收敛：已结束且无挂账无未答者整行折进计数行
 * 「近 N 天 M 单已结」（全史 /portfolio，逐单 /tab-board --all / collapse:false）。
 *
 * opts.dedupeDebt：活卡欠账与摘要骨架【挂账】段去重（补录二小修正）——活卡
 * 只保留压缩后新到的挂账；机械渲染无法判定某条挂账是否已被上一张骨架覆盖，
 * 故按实现判断取「删除」支：活卡不再重复 openItems 文本（待答未答为阻塞信号
 * 保留，tab 仍以明细行在场），挂账全文看 /tab-board（不 dedupe）或 /portfolio。
 */
export function renderBoard(
	records: TabRecord[],
	opts?: { now?: string; nowMs?: number; recentWindowMs?: number; dedupeDebt?: boolean; collapse?: boolean; detail?: boolean; debtOnly?: boolean; ownership?: OwnershipSummary; projectionDegraded?: string },
): string {
	const counts = { running: 0, reported: 0, exited: 0, closed: 0, "dead-inferred": 0, "orphan-snapshot": 0 } as Record<TabStatus, number>;
	for (const r of records) counts[r.status]++;
	const pending = records.filter((r) => (r.pendingQuestions ?? 0) > 0).length;
	const header =
		`[tab 看板] 共 ${records.length}：在跑 ${counts.running} · 已回执 ${counts.reported} · 已自退 ${counts.exited} · 已关闭 ${counts.closed} · 待答 ${pending}` +
		(counts["orphan-snapshot"] > 0 ? ` · 快照(无主) ${counts["orphan-snapshot"]}` : "") +
		(opts?.now ? ` · @ ${opts.now}` : "");
	if (records.length === 0) return `${header}\n（本会话没有 tab 记录）`;
	const nowMs = opts?.nowMs ?? Date.now();
	const lines: string[] = [header, BOARD_TABLE_HEADER];
	const settled: TabRecord[] = [];
	const collapse = opts?.collapse !== false;
	let rows = records.filter((r) => {
		const hasDebt = !isPlaceholderDebt(r.openItems) || (r.pendingQuestions ?? 0) > 0;
		if (collapse && r.status !== "running" && r.status !== "orphan-snapshot" && !hasDebt) {
			settled.push(r);
			return false;
		}
		return true;
	});
	// 补录十七：--debt 筛选（只看待处置/有欠账/需追问；筛选后仍按紧急度排序）
	if (opts?.debtOnly) rows = rows.filter(hasDispositionDebt);
	rows.sort((a, b) => urgencyRank(a) - urgencyRank(b));
	for (const r of rows) {
		const lc = liveCols(r.live, nowMs);
		const gist = opts?.dedupeDebt && !isPlaceholderDebt(r.openItems) && (r.pendingQuestions ?? 0) === 0
			? "（挂账全文见摘要骨架，/tab-board 或 /portfolio）"
			: gistOf(r);
		const cols = [
			`${r.label} (${r.project || "?"})`,
			STATUS_TEXT[r.status],
			lc.turns,
			lc.age,
			lc.ctx,
			lc.lastAction,
			lc.model,
			r.dispatched ? "派遣" : "自有",
			dispositionCol(r.deliveries),
			gist,
		];
		lines.push(cols.join(" | "));
		// detail 模式（tab_board 工具）：回执三字段全文逐行附后，不经截断
		if (opts?.detail) {
			if (r.outcome) lines.push(`    Outcome: ${r.outcome.replace(/\s+/g, " ").trim()}`);
			if (r.changes) lines.push(`    Changes: ${r.changes.replace(/\s+/g, " ").trim()}`);
			if (r.openItems && !isPlaceholderDebt(r.openItems)) lines.push(`    Open items: ${r.openItems.replace(/\s+/g, " ").trim()}`);
			// 自由笔记（补录十七）：仅 detail 显示，主表不占位；超 7 天提示可能过期
			if (r.note) {
				const stale = noteStale(r.noteUpdatedAt, nowMs);
				lines.push(`    Note${stale ? "（已超 7 天未更新，可能过期）" : ""}: ${oneLineN(r.note, 200)}${r.noteUpdatedAt ? `（@ ${r.noteUpdatedAt}${r.noteAuthor ? ` by ${r.noteAuthor}` : ""}）` : ""}`);
			}
		}
	}
	if (settled.length > 0 && collapse) {
		const days = opts?.recentWindowMs ? Math.round(opts.recentWindowMs / 3600000 / 24) : Math.round(BOARD_RECENT_DEFAULT_H / 24);
		lines.push(`…近 ${days} 天 ${settled.length} 单已结（全史 /portfolio，逐单 /tab-board --all）`);
	}
	// 归属构成页脚（补录十九）：计数口径自证——在跑数应等于真实存活持有者数；
	// tmux 不可用时保守（维持现势计数）并明确标注核对不可用。
	if (opts?.ownership) {
		const o = opts.ownership;
		lines.push(
			o.available
				? `存活核对：在跑 ${counts.running} = 窗口持有 ${o.window} + 快照活跃 ${o.fresh}${o.unknown > 0 ? ` + 未判定 ${o.unknown}（保守计在跑）` : ""} · 无主快照 ${o.orphaned}（不计在跑）`
				: `存活核对不可用（tmux 不可用；在跑计数保守沿用，未做归属判定）`,
		);
	}
	// 事件投影降级标注（BOARD-EVENTS-UNIFY 红线）：事件日志不可用时明确报出，
	// 读数已回退旧台账口径，不虚计。
	if (opts?.projectionDegraded) lines.push(`事件投影不可用（${opts.projectionDegraded}）：读数回退旧台账口径，未虚计`);
	// 五态页脚（§5 拍板）：一行总计，已结束不进页脚。
	lines.push(`五态总计：${stateCountsLine(records.map(fiveStateOf))}`);
	return lines.join("\n");
}

/** 固定表头（补录十一；补录十七加「处置」列）：全表同 schema，冷启动 LLM 亦可解。 */
export const BOARD_TABLE_HEADER = "名称(项目) | 相位 | 轮次 | 运行龄 | 上下文水位 | 最近工具 | 模型 | 来源 | 处置 | 要点";

/** N 字单行截断（要点列 ≤60、最近工具列截短）。 */
function oneLineN(s: string, max: number): string {
	const one = s.replace(/\s+/g, " ").trim();
	return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

/** 120 字单行（时间线/事件摘要用，保留旧口径）。 */
function oneLine(s: string): string {
	return oneLineN(s, 120);
}

/* ------------------------------------------------------------------ */
/* portfolio 只读工具（DESIGN-final §7 Phase 7）                      */
/* ------------------------------------------------------------------ */

export type TabTimelineEventKind =
	| "question"
	| "answered"
	| "report"
	| "exited"
	| "closed"
	// 补录十七（§6）：投递→处置时间线两事件（dispositions 由 portfolio 消费方注入）
	| "delivered"
	| "disposed";

/** 台账事件时间线的一条：机械提取自会话条目，零 LLM。 */
export interface TabTimelineEvent {
	/** 事件归属 tab（展示标签）。 */
	label: string;
	at: string;
	kind: TabTimelineEventKind;
	/** 一行摘要（问题/答案/回执结论/自退原因/处置档位+说明）。 */
	text: string;
}

/** 从会话条目提取事件时间线（与 extractTabRecords 同源的防御性解析）。 */
export function extractTabEvents(entries: unknown[]): TabTimelineEvent[] {
	const out: TabTimelineEvent[] = [];
	for (const raw of entries) {
		const e = raw as { type?: string; customType?: string; details?: unknown; message?: { role?: string; content?: unknown } };
		if (e?.type === "custom_message") {
			const d = e.details as Record<string, unknown> | undefined;
			if (e.customType === "tab-question" && d && typeof d.tabLabel === "string") {
				out.push({
					label: d.tabLabel,
					at: typeof d.at === "string" ? d.at : "",
					kind: "question",
					text: oneLine(String(d.text ?? "")),
				});
			} else if (e.customType === "tab-relay" && d && d.delivered === true && typeof d.tabLabel === "string") {
				out.push({
					label: d.tabLabel,
					at: typeof d.at === "string" ? d.at : "",
					kind: "answered",
					text: oneLine(String(d.answer ?? "")),
				});
			} else if (e.customType === "tab-tombstone" && d && typeof d.tabLabel === "string") {
				out.push({
					label: d.tabLabel,
					at: typeof d.exitedAt === "string" ? d.exitedAt : "",
					kind: "exited",
					text: `空闲 ${typeof d.idleMinutes === "number" ? d.idleMinutes : "?"}min 无追问自退`,
				});
			}
			continue;
		}
		if (e?.type === "message" && e.message?.role === "user") {
			const parsed = parseReportMessage(userText(e.message.content));
			if (parsed) {
				out.push({
					label: parsed.label,
					at: parsed.lastAt,
					kind: "report",
					text: parsed.outcome ?? "（回执无 Outcome 行）",
				});
			}
		}
	}
	return out;
}

/** portfolio 条目：TabRecord 全量字段 + 该 tab 的事件时间线。 */
export interface PortfolioTab {
	label: string;
	project: string;
	status: TabStatus;
	lastAt?: string;
	exitedAt?: string;
	closedAt?: string;
	closedBy?: string;
	closedReason?: string;
	deadAt?: string;
	deadReason?: string;
	orphanAt?: string;
	orphanReason?: string;
	note?: string;
	noteUpdatedAt?: string;
	noteAuthor?: string;
	outcome?: string;
	changes?: string;
	openItems?: string;
	pendingQuestions?: number;
	/** §6 处置统计（补录十七）。 */
	deliveries?: TabDispositions;
	timeline: TabTimelineEvent[];
}

/**
 * 组装结构化台账视图：统计 + 每 tab 全字段 + 时间线（事件按条目序）。
 * 补录十七（§6）：dispositions = 处置台账记录，逐条转投递/处置两时间线事件
 * （delivered/disposed）并入每 tab 的 timeline（投递→处置时间线）。
 */
export function portfolioView(
	records: TabRecord[],
	events: TabTimelineEvent[],
	now?: string,
	dispositions?: DeliveryRecord[],
): { generatedAt: string; summary: Record<TabStatus, number> & { total: number; pendingQuestions: number }; tabs: PortfolioTab[] } {
	const buckets = new Map<string, TabTimelineEvent[]>();
	for (const ev of events) {
		const list = buckets.get(ev.label) ?? [];
		list.push(ev);
		buckets.set(ev.label, list);
	}
	// §6 投递→处置时间线：投递（delivered）+ 每次实质改档（disposed）
	for (const rec of dispositions ?? []) {
		const list = buckets.get(rec.tab) ?? [];
		list.push({
			label: rec.tab,
			at: rec.settledAt,
			kind: "delivered",
			text: `投递 ${rec.id} · kind:${rec.kind}${rec.turn != null ? ` · 第 ${rec.turn} 轮` : ""}`,
		});
		for (const h of rec.history) {
			if (h.to === "待处置" && h.from === "待处置") continue; // 入账事件不重复
			list.push({
				label: rec.tab,
				at: h.at,
				kind: "disposed",
				text: `${rec.id} ${h.from}→${h.to}${h.by ? ` by ${h.by}` : ""}${h.note ? `：${oneLine(h.note)}` : ""}`,
			});
		}
		buckets.set(rec.tab, list);
	}
	const counts = { running: 0, reported: 0, exited: 0, closed: 0, "dead-inferred": 0, "orphan-snapshot": 0 } as Record<TabStatus, number>;
	let pending = 0;
	const tabs: PortfolioTab[] = records.map((r) => {
		counts[r.status]++;
		pending += r.pendingQuestions ?? 0;
		// 关闭审计事件（tab_close 写入台账字段，portfolio 时间线机械呈现）
		if (r.status === "closed" && r.closedAt) {
			buckets.set(r.label, [
				...(buckets.get(r.label) ?? []),
				{
					label: r.label,
					at: r.closedAt,
					kind: "closed" as const,
					text: `origin 关闭${r.closedBy ? ` by ${r.closedBy}` : ""}${r.closedReason ? `（${r.closedReason}）` : ""}`,
				},
			]);
		}
		return {
			label: r.label,
			project: r.project,
			status: r.status,
			...(r.lastAt ? { lastAt: r.lastAt } : {}),
			...(r.exitedAt ? { exitedAt: r.exitedAt } : {}),
			...(r.closedAt ? { closedAt: r.closedAt } : {}),
			...(r.closedBy ? { closedBy: r.closedBy } : {}),
			...(r.closedReason ? { closedReason: r.closedReason } : {}),
			...(r.deadAt ? { deadAt: r.deadAt, ...(r.deadReason ? { deadReason: r.deadReason } : {}) } : {}),
			...(r.orphanAt ? { orphanAt: r.orphanAt, ...(r.orphanReason ? { orphanReason: r.orphanReason } : {}) } : {}),
			...(r.note ? { note: r.note, ...(r.noteUpdatedAt ? { noteUpdatedAt: r.noteUpdatedAt } : {}), ...(r.noteAuthor ? { noteAuthor: r.noteAuthor } : {}) } : {}),
			...(r.outcome ? { outcome: r.outcome } : {}),
			...(r.changes ? { changes: r.changes } : {}),
			...(r.openItems ? { openItems: r.openItems } : {}),
			...(r.pendingQuestions ? { pendingQuestions: r.pendingQuestions } : {}),
			...(r.deliveries ? { deliveries: r.deliveries } : {}),
			timeline: buckets.get(r.label) ?? [],
		};
	});
	return {
		generatedAt: now ?? new Date().toISOString(),
		summary: { total: records.length, running: counts.running, reported: counts.reported, exited: counts.exited, closed: counts.closed, "dead-inferred": counts["dead-inferred"], "orphan-snapshot": counts["orphan-snapshot"], pendingQuestions: pending },
		tabs,
	};
}

/* ------------------------------------------------------------------ */
/* unified 压缩看板（DESIGN-final.md 压缩骨架节·拍板更新）              */
/* ------------------------------------------------------------------ */

/** unified 卡片抬头标记：既是渲染头，也是“上一张卡”识别锚。 */
export const UNIFIED_MARKER = "[压缩看板]";

/** 从上次压缩摘要中识别 unified 卡的骨架段（供累积继承；非 unified 原文跳过）。 */
export function previousSkeleton(previousSummary: string | undefined): string | undefined {
	if (!previousSummary?.startsWith(UNIFIED_MARKER)) return undefined;
	const end = previousSummary.indexOf("[tab 看板]");
	const body = (end > 0 ? previousSummary.slice(0, end) : previousSummary).trim();
	// 剥掉标记头行（继承基线只要骨架段）；剥完为空 → 无骨架段可继承
	const stripped = body.startsWith(UNIFIED_MARKER) ? body.slice(UNIFIED_MARKER.length).trim() : body;
	return stripped || undefined;
}

/**
 * 填槽 prompt：摘要骨架 v2——分拣员模式（DESIGN-final.md 补录三）。
 * 骨架 = 叙事帽（主线）+ 台账身（工作台/毕业/丢弃 三去向）。压缩时对每条
 * 候选内容三选一申报去向，无申报不得入卡；禁原样抄写升级为本条通则。
 * 段名口径：传统四段重映射——挂账→【工作台】，决定/偏好/线索合并为
 * 【毕业】（去文件/章程的指针与待写清单），新增【丢弃】（声明理由）。
 * 有界双保险之一：字数约束写进 prompt（渲染端 clamp 兜底）。
 */
export function skeletonInstructions(previousCard?: string): string {
	const prev = previousCard?.trim()
		? `\n\n## 上一张压缩看板（累积基线）\n逐条分拣其条目：仍要动的留工作台（措辞有更新，禁原样照抄）、已固化/已交付的毕业（留指针）、不再相关的丢弃（附理由）。上一张卡里已标 ⚠️陈账 的条目若仍要保留，必须换措辞并说明为什么这届还不处置。输出全量合并后的卡，不是增量。\n---\n${previousCard.trim()}\n---`
		: "";
	return `你在为一次上下文压缩担任“分拣员”：把候选内容逐条分拣申报去向，填入固定骨架。严格按以下四段输出，段序固定；【主线】必填；【工作台】【毕业】【丢弃】某段没有内容就整段省略（不要输出空段标题）。每条一行；这是全量合并卡，不是本次增量。无申报去向的内容不得入卡；禁止把上一张卡的条目原样抄写进来。

【主线】两三行叙事帽：①一句话阶段弧线（这几轮在干什么、走到哪）②当前讨论线头（正在讨论什么）③用户悬而未决的意图（提了但还没落实/没答的）。总长 ≤120 字。
【工作台】近期真要动的事项（原“挂账”）——只有近期确实会动手的才留这里，每条 ≤60 字，并尽量写明下一步动作。对账心态：BACKLOG.md 有而对话无进展的标“（对话无进展）”。
【毕业】离开卡片、固化进文件的条目（原“决定/偏好/线索”合并）：已交付的决定只留方向+一句理由+commit/文件指针；用户偏好毕业进章程，写成“待写 AGENTS.md: <一句话>”；线索只留指针（正本在哪）。注意：本管线没有写文件的工具权限，“当场固化”以明确的“待写 <文件>: <内容>”待写清单呈现，由下回合执行落盘。每条 ≤80 字。
【丢弃】本轮决定不再保留的内容 + 一句丢弃理由（已过时/已由文件承载/噪声）。每条 ≤60 字。

不要输出任何其他内容（无开场白、无结尾、无 markdown 代码块）。${prev}`;
}

/* ------------------------------------------------------------------ */
/* 分拣员机械审计（补录三第 4 条：判断软、审计硬）                        */
/* ------------------------------------------------------------------ */

/** v2 骨架段名（段序固定；工作台/毕业/丢弃为三去向段）。 */
export const SKELETON_SECTIONS = ["主线", "工作台", "毕业", "丢弃"] as const;
export type SkeletonSection = (typeof SKELETON_SECTIONS)[number];
/** 传统段名 → v2 分拣语义映射（继承旧卡时口径对齐用）。 */
export const LEGACY_SECTION_MAP: Record<string, SkeletonSection> = {
	挂账: "工作台",
	决定: "毕业",
	偏好: "毕业",
	线索: "毕业",
};

export interface SkeletonAudit {
	/** false = 本轮分拣失败，调用方降级为骨架空 + 活卡兜底。 */
	ok: boolean;
	reason?: string;
	/** 审计后的骨架（ok 时 = 原文 + ⚠️ 标注；!ok 时为空串）。 */
	skeleton: string;
	/** 机械标 ⚠️陈账 的条目数（连续留工作台且措辞未变）。 */
	staleCount: number;
	/** 旧卡条目在新卡三去向段均未出现的违规清单（调用方记日志）。 */
	violations: string[];
	/** 毕业指针超 7 天未处置、标 ⚠️超期沉底 的条目数（TTL 机械兜底）。 */
	expiredCount: number;
}

interface SkeletonParsed {
	sections: Partial<Record<SkeletonSection, string[]>>;
	/** 原样行（含段头），用于标注后重组。 */
	lines: { head: SkeletonSection; text: string }[];
}

function normalizeEntry(line: string): string {
	return line
		.replace(/^[-*•\s]+/, "")
		.replace(/\s*⚠️(?:陈账|超期沉底)\s*$/, "")
		.trim();
}

/** 解析骨架文本为分节行；非段文本忽略；旧段名按映射归入 v2 段。 */
export function parseSkeleton(text: string): SkeletonParsed {
	const sections: Partial<Record<SkeletonSection, string[]>> = {};
	const lines: { head: SkeletonSection; text: string }[] = [];
	let current: SkeletonSection | undefined;
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		const m = line.match(/^【([^】]+)】\s*(.*)$/);
		if (m) {
			const name = m[1];
			const head = (SKELETON_SECTIONS as readonly string[]).includes(name)
				? (name as SkeletonSection)
				: LEGACY_SECTION_MAP[name];
			if (!head) continue;
			current = head;
			const body = m[2].trim();
			const items = body ? [body] : [];
			sections[head] = [...(sections[head] ?? []), ...items];
			lines.push({ head, text: line });
			continue;
		}
		// 段头独行排版：后续非段行归属当前段（与 clampSkeleton 的 split(/(?=【)/) 归属口径对齐）
		if (current) {
			sections[current] = [...(sections[current] ?? []), line];
			lines.push({ head: current, text: line });
		}
	}
	return { sections, lines };
}

const EXPIRE_DAYS = 7;

function isExpiredPointer(entry: string, now: Date): boolean {
	const m = entry.match(/(\d{4})-(\d{2})-(\d{2})/);
	if (!m) return false;
	const at = Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
	return Number.isFinite(at) && now.getTime() - at > EXPIRE_DAYS * 86_400_000;
}

/**
 * 机械审计（补录三第 4 条 + 第 5 条 TTL 兜底）：
 * ① 格式：主线段缺失/为空，或三去向段全缺 → 分拣失败（ok=false，降级骨架空）。
 * ② 陈账：上一张卡工作台（旧卡挂账）条目在本卡工作台原样保留（措辞未变）
 *    → 机械标 ⚠️陈账（累积卡语义：出现即已连续 ≥2 届）。
 * ③ 违规：旧卡条目在新卡三去向段均未出现 → 计入 violations（调用方记日志）。
 * ④ TTL：毕业段指针带 (YYYY-MM-DD) 且超 7 天 → 标 ⚠️超期沉底（沉底候选）。
 */
export function auditSkeleton(newText: string, prevText?: string, now: Date = new Date()): SkeletonAudit {
	const fresh = parseSkeleton(newText);
	const mainline = (fresh.sections["主线"] ?? []).join(" ").trim();
	if (!mainline) {
		return { ok: false, reason: `主线段缺失或为空`, skeleton: "", staleCount: 0, violations: [], expiredCount: 0 };
	}
	const dest = (["工作台", "毕业", "丢弃"] as const).some((s) => (fresh.sections[s] ?? []).length > 0);
	if (!dest) {
		return { ok: false, reason: `三去向段（工作台/毕业/丢弃）全缺`, skeleton: "", staleCount: 0, violations: [], expiredCount: 0 };
	}

	// ② 陈账：新旧工作台条目归一化比对
	const staleKeys = new Set<string>();
	let staleCount = 0;
	const prevWorkbench = prevText ? (parseSkeleton(prevText).sections["工作台"] ?? []) : [];
	const prevKeys = new Set(prevWorkbench.map(normalizeEntry));
	for (const entry of fresh.sections["工作台"] ?? []) {
		const key = normalizeEntry(entry);
		if (prevKeys.has(key)) {
			staleKeys.add(key);
			staleCount++;
		}
	}

	// ③ 违规：旧卡三去向条目在新卡全部去向中无着落
	const violations: string[] = [];
	if (prevText) {
		const prevParsed = parseSkeleton(prevText);
		const newKeys = new Set(
			(["工作台", "毕业", "丢弃"] as const).flatMap((s) => (fresh.sections[s] ?? []).map(normalizeEntry)),
		);
		for (const s of ["工作台", "毕业", "丢弃"] as const) {
			for (const entry of prevParsed.sections[s] ?? []) {
				const key = normalizeEntry(entry);
				if (key && !newKeys.has(key)) violations.push(`旧卡【${s}】条目未申报去向: ${key}`);
			}
		}
	}

	// ④ TTL：毕业指针超期
	let expiredCount = 0;
	const expired = new Set<string>();
	for (const entry of fresh.sections["毕业"] ?? []) {
		const key = normalizeEntry(entry);
		if (isExpiredPointer(key, now)) {
			expired.add(key);
			expiredCount++;
		}
	}

	// 重组：逐行标注（陈账/超期；已带 ⚠️ 的行不重复标）
	const out: string[] = [];
	for (const { head, text: line } of fresh.lines) {
		let rendered = line;
		if (head === "工作台" || head === "毕业") {
			const key = normalizeEntry((line.match(/^【[^】]+】\s*(.*)$/)?.[1] ?? line) || "");
			const marks: string[] = [];
			if (head === "工作台" && staleKeys.has(key)) marks.push("⚠️陈账");
			if (head === "毕业" && expired.has(key)) marks.push("⚠️超期沉底");
			if (marks.length && !line.includes("⚠️")) rendered = `${line} ${marks.join("")}`;
		}
		out.push(rendered);
	}
	return { ok: true, skeleton: out.join("\n"), staleCount, violations, expiredCount };
}

/**
 * 有界双保险之二：渲染端截断——空段整段省略、单行 clamp、线索段封顶 8 条。
 */
export function clampSkeleton(text: string): string {
	const out: string[] = [];
	for (const section of text.split(/(?=【)/)) {
		const lines = section.split("\n").map((l) => l.trim()).filter((l) => l);
		if (lines.length === 0) continue;
		// 段头可能与首条同线（“【决定】决定1”）：拆开，内容并入条目
		const headMatch = lines[0].match(/^(【[^】]*】)\s*(.*)$/);
		if (!headMatch) continue;
		const head = headMatch[1];
		const body = (headMatch[2] ? [headMatch[2], ...lines.slice(1)] : lines.slice(1)).map((l) => clampLine(l));
		if (!head.startsWith("【") || body.length === 0) continue; // 非段文本或空段：省略
		const capped =
			head === "【线索】" ? body.slice(0, 8)
			: SKELETON_SECTION_CAPS[head] !== undefined ? body.slice(0, SKELETON_SECTION_CAPS[head])
			: body;
		out.push([head, ...capped].join("\n"));
	}
	return out.join("\n");
}

/** v2 分拣骨架段封顶（有界双保险：主线两三行、其余段防长尾）。 */
const SKELETON_SECTION_CAPS: Record<string, number> = { "【主线】": 3, "【工作台】": 12, "【毕业】": 12, "【丢弃】": 12 };

function clampLine(line: string, max = 200): string {
	return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

/** 组装 unified 卡：标记头 + 骨架四段（LLM 填槽，clamp 后）+ tab 明细段（零 LLM 渲染器）。 */
export function buildUnifiedCard(skeletonText: string, boardText: string): string {
	const top = clampSkeleton(skeletonText);
	return [UNIFIED_MARKER, top, boardText].filter((s) => s.trim()).join("\n");
}

/* ------------------------------------------------------------------ */
/* 活看板（原地刷新）+ TTL 对齐维护                                    */
/* ------------------------------------------------------------------ */

/** 活看板 tick 周期 env（毫秒）。 */
export const BOARD_TICK_ENV_VAR = "PI_PPS_BOARD_TICK_MS";
export const BOARD_TICK_DEFAULT_MS = 30_000;
/** TTL 对齐维护：空闲触发阈值 env（分钟，按 provider 保守配）。 */
export const COMPACT_IDLE_ENV_VAR = "PI_PPS_COMPACT_IDLE_MIN";
export const COMPACT_IDLE_DEFAULT_MIN = 35;

export function resolveBoardTickMs(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[BOARD_TICK_ENV_VAR]);
	return Number.isFinite(n) && n >= 250 ? n : BOARD_TICK_DEFAULT_MS;
}

export function resolveCompactIdleMin(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[COMPACT_IDLE_ENV_VAR]);
	return Number.isFinite(n) && n > 0 ? n : COMPACT_IDLE_DEFAULT_MIN;
}

/**
 * TTL 对齐维护判定：空闲时长 ≥ 阈值且本空闲窗尚未触发过 → 发起一次
 * unified 压缩（吃缓存尾热）。活跃期（lastActivity 距 now 小于阈值）绝不
 * 触发——前缀只在冷缓存时机被改写。
 */
export function maintenanceDue(lastActivityMs: number, nowMs: number, idleMin: number, alreadyRequested: boolean): boolean {
	if (alreadyRequested) return false;
	const idle = (nowMs - lastActivityMs) / 60000;
	return Number.isFinite(idle) && idle >= idleMin;
}

/**
 * 活看板刷新判定：与在架卡片内容不同才需要动（仅状态变化才改写）。
 */
export function refreshNeeded(liveCardText: string | undefined, freshText: string): boolean {
	return liveCardText !== freshText;
}
