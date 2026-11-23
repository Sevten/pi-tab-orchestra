/**
 * board — 工程看板（确定性 tab 生命周期台账，零 LLM）。
 *
 * 目标：上下文压缩把对话历史清掉之后，管家仍然知道「派出过哪些 tab、
 * 哪些在跑、哪些已回执及结论、哪些已自退」。看板数据全部来自确定性来源
 * ——会话条目里的回执/自退/提问卡片与状态快照——渲染是纯字符串拼接，
 * 不经过任何模型。
 *
 * 数据来源（全部可在会话条目/快照文件里机械识别）：
 * - 回执：mailbox 投递注入的 user 消息，抬头 `[report from tab LABEL (PROJECT) sid:SESSIONID]`
 *   （2026-11-17 起新格式带 sid；老格式降级 label+时点判据兜底）；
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
import { fmtDuration } from "../core/ui-util.ts";
import { debugLog } from "../core/debug.ts";
import type { OwnershipSummary } from "./reconcile-core.ts";
import { ownershipVerdict, type LegacyAliveContext, type WindowIdByLabel, type WindowIndexByLabel } from "./reconcile-core.ts";
import type { BoardFiveState } from "./projection.ts";

/** §15 定稿：每行欠账两计数——进 N（tab→origin 未处置投递）/ 出 N（origin→tab 未消费下行）。 */
/** 待处置投递的最小形状（投影 unacked 与旧台账记录同构取这几个字段）。 */
export interface PendingDeliveryLike {
	id: string;
	kind: string;
	settledAt?: string;
	summary?: string;
	/** 归属会话（可定位 = 能拉取正文/销读）。缺/null = 幽灵账。 */
	sessionId?: string | null;
}

/**
 * 待处置投递并集（单 5 · 台账兜底，2026-11-11 红单）：
 * 投影（deliver 事件 fold）是权威态，但**事件缺失时不得吞账**——台账里有、事件里没有
 * 的待处置投递同样必须进看板（宁可多显不可漏显）。
 * - 去重键 = deliveryId（同一笔既在投影又在台账只算一次）；
 * - 返回 `perLedgerOnly` 便于对账/诊断（>0 即「事件侧缺失」的可见证据）；
 * - 只做纯计算：voided/已处置的过滤由调用方（已 applyEventOverlay 的台账）完成。
 */
export function unionPendingDeliveries(
	projected: readonly PendingDeliveryLike[],
	ledged: readonly PendingDeliveryLike[],
): { all: PendingDeliveryLike[]; inCount: number; inQuestions: number; perLedgerOnly: number } {
	const seen = new Set<string>();
	const all: PendingDeliveryLike[] = [];
	for (const d of projected) {
		if (!d.id || seen.has(d.id)) continue;
		seen.add(d.id);
		all.push(d);
	}
	let perLedgerOnly = 0;
	for (const d of ledged) {
		if (!d.id || seen.has(d.id)) continue;
		seen.add(d.id);
		all.push(d);
		perLedgerOnly++;
	}
	return {
		all,
		inCount: all.filter((d) => d.kind === "结论").length,
		inQuestions: all.filter((d) => d.kind === "提问").length,
		perLedgerOnly,
	};
}

/**
 * 幽灵账分流（单 6，2026-11-11 红单追加）：**不可定位**（无 sessionId）的待处置投递
 * 不计进计数、不成行、不触发唤醒——它既拉不到正文也销不掉未读，把它当「实质变化」只会
 * 制造无法处置的欠账。仍然保留在返回值里（`unlocatable`），供 --full/清理项呈现。
 * 已退但 **sessionId 齐全**的投递不在此列：它可定位、可拉取、可销读（正常欠账）。
 */
export function splitLocatablePending(records: readonly PendingDeliveryLike[]): {
	locatable: PendingDeliveryLike[];
	unlocatable: PendingDeliveryLike[];
} {
	const locatable: PendingDeliveryLike[] = [];
	const unlocatable: PendingDeliveryLike[] = [];
	for (const d of records) {
		if (typeof d.sessionId === "string" && d.sessionId.trim() !== "") locatable.push(d);
		else unlocatable.push(d);
	}
	return { locatable, unlocatable };
}

export interface TabCounts {
	inCount: number;
	/** 未读数（2026-11-11 拍板）：未销读实质事件数（投递精确销读 + 异常/退场 tab 级查看销）。 */
	unread: number;
	/** 进 N 中 kind:提问 的笔数（⚑ 标注取数）。 */
	inQuestions: number;
	outCount: number;
}

/** P3b 承诺清单等待方（已退役为查询过滤条件，类型保留供旧记录兼容读取）。 */
export type WaitingParty = "等你" | "等我" | "等tab";

/** 看板上一行 = 一个 tab 的生命周期记录。 */
export interface TabRecord {
	/** 展示标签（如 api-1a2b3c4d），也是台账 key（报告文本里没有 sessionId）。 */
	label: string;
	/** 归属 sessionId（2026-11-16 标签碰撞修复）：快照行携带；看板叠加按 sessionId 精确取投影行。 */
	sessionId?: string;
	/** 派遣血缘（@103 回归修复单，2026-11-22）：投影 spawn 事件 originSessionId 回填，
	 *  board-scope 血缘判据（行 originSessionId === 本席会话 id）的取数面。 */
	originSessionId?: string;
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
	/** 机械摘要（v2 · S3）：最新投递正文首非空行截断 ~40 字，零 LLM；看板行呈现，正文不推送。 */
	summary?: string;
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
	/** 未处置投递（单 2 可发现性）：逐条带 id + 机械摘要，供 --detail 与
	 *  tab_close 提醒直接给出可执行的 tab_ack 清单（零 LLM）。 */
	pendingDeliveries?: { id: string; kind: string; settledAt?: string; summary?: string }[];
	/** 孤儿投递行（单 2）：board 无此 label 记录、仅由投递/事件投影合成。 */
	orphanDeliveryRow?: boolean;
	/** P3b 承诺清单：任务一句话（事件层 goal 投影；提取失败留空，展示回退 tab 名）。 */
	goal?: string;
	/** P3b 承诺清单：首个生命周期事件时间（spawn/adopt/reopen at）。 */
	startedAt?: string;
	/** P3b 承诺清单等待方（已退役，历史记录兼容读取；渲染不再消费）。 */
	waitingParty?: WaitingParty;
	waitingSince?: string;
	/** §15 定稿：进 N（未处置投递，含 ⚑ 提问子计数）/ 出 N（未消费下行）。 */
	counts?: TabCounts;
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
	/** 当前在跑的工具调用（单 B #3：看板行调用态，2026-11-23 拍板）。 */
	currentTool?: { tool: string; summary: string; startedAt: string };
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
/** 新格式回执头（2026-11-17 拍板：带 sessionId，解析精确归属到 session，不做老格式兼容）：
 *  `[report from tab LABEL (PROJECT) sid:SESSIONID]`。老格式（无 sid 段）降级：
 *  按 label 匹配 + 时点判据（dropStaleLabelReport）兜底，debugLog 留痕。 */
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

/** 解析回执注入消息：抬头行 + RETURN REPORT 骨架的 Outcome/Changes/Open items。
 *  新格式头带 sid 段（精确归属 session）；老格式（label+时点判据兜底）debugLog
 *  一条后按原行为解析（sessionId 缺省）。 */
export function parseReportMessage(text: string, fallbackAt = ""): Omit<TabRecord, "status"> | null {
	if (!text.startsWith(REPORT_PREFIX)) return null;
	const nl = text.indexOf("]\n");
	const head = nl >= 0 ? text.slice(0, nl + 1) : text;
	const m = head.match(/^\[report from tab (\S+) \(([^\]]*)\) sid:([^\]]+)\]$/);
	if (m) {
		const body = nl >= 0 ? text.slice(nl + 2) : "";
		return {
			label: m[1],
			project: m[2],
			sessionId: m[3],
			outcome: grabSection(body, "Outcome") ?? undefined,
			changes: grabSection(body, "Changes") ?? undefined,
			openItems: openItemsOf(body),
			lastAt: fallbackAt,
		};
	}
	// 老格式降级路径（不做兼容但如实兜底）：label 匹配 + dropStaleLabelReport 时点判据
	const legacy = head.match(/^\[report from tab (\S+) \(([^\]]*)\)\]$/);
	if (legacy) {
		debugLog("[pi-tab-orchestra board]", `legacy report envelope without sid from "${legacy[1]}"（老格式降级：label+时点判据兜底）`);
		const body = nl >= 0 ? text.slice(nl + 2) : "";
		return {
			label: legacy[1],
			project: legacy[2],
			outcome: grabSection(body, "Outcome") ?? undefined,
			changes: grabSection(body, "Changes") ?? undefined,
			openItems: openItemsOf(body),
			lastAt: fallbackAt,
		};
	}
	return null;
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
					...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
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
	snapshots: { label: string; sessionId?: string; project: string; phase: string; lastEventAt?: string; turns?: number; startedAt?: string; ctxPercent?: number | null; lastAction?: string; model?: string; errStreak?: number; lastError?: { message: string; at: string }; dispatched?: boolean; currentTool?: { tool: string; summary: string; startedAt: string } }[],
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
			...(s.currentTool ? { currentTool: s.currentTool } : {}),
		};
		const rec = byLabel.get(s.label);
		// 同名新旧席让位（2026-11-23 看板一致性三修④）：台账终态行（旧席退场）按
		// label 压住同名新席的在跑快照，新管家在板上被渲染成「已退」（真机实证：
		// llm 项目旧席关闭后重开同名新席，活窗 0）。机械判据：台账行已终态 ∧ 快照
		// 带 sessionId ∧ 两者身份不同（或台账行无 sessionId 无法证同）→ 旧终态行
		// 让位，快照新席行照常入列；旧席退场事实仍在事件日志/投影（tab_history
		// 可考），其欠账由投递叠加层（byTab/孤儿行）独立呈现，不随行消失。
		// 身份相同（同会话重放/同 id 快照）不变：台账相位为准的既有语义不动。
		const recTerminal = rec?.status === "exited" || rec?.status === "closed" || rec?.status === "dead-inferred";
		const identityRotated = Boolean(recTerminal && s.sessionId && (!rec!.sessionId || rec!.sessionId !== s.sessionId));
		if (rec && identityRotated) {
			const i = out.indexOf(rec);
			if (i >= 0) out.splice(i, 1);
			byLabel.delete(s.label);
		} else if (rec) {
			// 已有记录：台账相位为准，快照只补在跑统计（渲染增强）+ 来源判定
			rec.live = Object.keys(stat).length ? stat : undefined;
			if (s.dispatched) rec.dispatched = true;
			continue;
		}
		const at = Date.parse(s.lastEventAt ?? "");
		if (!Number.isFinite(at) || now - at > freshMs) continue; // 无时间戳=未知来源，保守跳过
		const fresh: TabRecord = { label: s.label, project: s.project, status: "running", lastAt: "", ...(s.dispatched ? { dispatched: true } : {}) };
		if (s.sessionId) fresh.sessionId = s.sessionId;
		if (Object.keys(stat).length) fresh.live = stat;
		out.push(fresh);
		byLabel.set(s.label, fresh);
	}
	return out;
}

/**
 * 标签碰撞防串档（2026-11-16）：回执文本信封只带 label 不带 sessionId，提取层
 * 按 label 折叠，同 label 旧窗的 Outcome/Changes 会残留在新单行上（实测：新单
 * 行显示八天前旧窗回执）。机械判据：提取层的 lastAt 早于本轮运行 startedAt，
 * 即是上一代同 label tab 的残留 → 整体剔掉（不改事件/台账，仅看板视图层）。
 */
export function dropStaleLabelReport(rec: TabRecord, startedAt?: string): TabRecord {
	if (!startedAt || !rec.outcome) return rec;
	const base = rec.exitedAt || rec.lastAt;
	if (!base || Date.parse(base) >= Date.parse(startedAt)) return rec;
	const out = { ...rec };
	delete out.outcome;
	delete out.changes;
	delete out.openItems;
	delete out.summary;
	return out;
}

/** 空台账。 */
export function emptyLedger(now: string): BoardLedger {
	return { v: BOARD_LEDGER_VERSION, updatedAt: now, tabs: {} };
}

/** 合并提取结果进台账（新事件覆盖旧状态）。 */
export function mergeIntoLedger(ledger: BoardLedger, records: TabRecord[], now: string): BoardLedger {
	// 同名新旧席让位配套（2026-11-23 三修④）：mergeSnapshots 已把旧终态行剔掉，
	// 这里再守一道——写入前若同 label 已有终态旧行且新行身份不同（ sessionId
	// 不同或旧行无 id），旧行让位（删除）再写入，防止会话轮换后旧退场状态
	// 经台账回放重新盖住新席。同 id（同会话重放）合并语义不变。
	for (const r of records) {
		const prev = ledger.tabs[r.label];
		const prevTerminal = prev?.status === "exited" || prev?.status === "closed" || prev?.status === "dead-inferred";
		const rotated = Boolean(prevTerminal && r.sessionId && (!prev.sessionId || prev.sessionId !== r.sessionId));
		if (rotated) delete ledger.tabs[r.label];
		ledger.tabs[r.label] = { ...(ledger.tabs[r.label] ?? {}), ...r };
	}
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

/** 老化近窗 env（小时）：已结 tab 计数行的统计窗，默认 7d=168h（补录二「近 7 天 N 单已结」）。 */
export const BOARD_RECENT_ENV_VAR = "PI_PPS_BOARD_RECENT_H";
export const BOARD_RECENT_DEFAULT_H = 168;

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

/**
 * 机械相位三元组（BOARD-EVENTS-UNIFY §5 §15 定稿）：回合内 / 空闲 / 已退。
 * 只报机械事实，不做"任务是否结束"的运行时语义判断。
 */
export type MechPhase = "回合内" | "空闲" | "已退";

const TERMINAL_STATUS: ReadonlySet<TabStatus> = new Set(["exited", "closed", "dead-inferred"]);

export function mechPhaseOf(r: TabRecord): MechPhase {
	if (TERMINAL_STATUS.has(r.status)) return "已退";
	// 快照(无主)：归属异常可见可排查，按空闲呈现（不伪装成已退/回合内）
	if (r.status === "orphan-snapshot") return "空闲";
	// 已回执： settle 后停在提示符（默认空闲）；快照显示仍活跃才按回合内
	if (r.status === "reported") return r.live?.phase && r.live.phase !== "idle" ? "回合内" : "空闲";
	return r.live?.phase === "idle" ? "空闲" : "回合内";
}

/**
 * 五态判定（已退役为查询过滤条件，BOARD-EVENTS-UNIFY §5 §15 定稿；仅
 * --status 筛选与旧视图兼容继续可用，不再是行级状态或页脚总计）。
 *
 * 补录四十一·追加（2026-11-18）：`errStreak → 异常` 一路可过**窗口持有前提**
 * （可选第二参，传入才生效；缺省保持旧行为，旧调用点零回归）。
 * 注意与上一行 `orphan-snapshot → 异常` 的**区别**（勿混）：那条判的是「行状态本身
 * 就是无主快照」（归属判定已经给出结论），不需要也不应再沾窗口前提；本条判的是
 * 「快照自报的 errStreak」，陈旧快照会外溢到有主的活窗行，故需要窗口前提。
 */
export function fiveStateOf(r: TabRecord, windowCtx?: AnomalyWindowContext): BoardFiveState {
	if (r.status === "running") return "在跑";
	if (r.status === "orphan-snapshot") return "异常";
	if ((r.pendingQuestions ?? 0) > 0) return "待答";
	if (errStreakHighWaterMark(r, windowCtx)) return "异常";
	const d = r.deliveries;
	if ((d && (d.debt > 0 || d.followUp > 0 || d.stalePending > 0)) || !isPlaceholderDebt(r.openItems)) return "挂账";
	return "已结束";
}

/** 行是否计「活窗」（回合内/空闲；无主快照与已退不计——§11-5 一致性口径）。 */
export function isLiveRow(r: TabRecord): boolean {
	return r.status !== "orphan-snapshot" && mechPhaseOf(r) !== "已退";
}

/** 记录的进/出计数（缺省视为 0）。 */
export function countsOf(r: TabRecord): TabCounts {
	const c = r.counts;
	const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
	return c
		? { inCount: n(c.inCount), inQuestions: n(c.inQuestions), outCount: n(c.outCount), unread: n(c.unread) }
		: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 };
}

/* ⚠ 命名分叉是**故意的**，勿同步改（2026-11-11 用户拍板）：
 *  - 展示名（本文件的 countsCol/countsLine/countsRoster 文案）= 待处置/未读/⚑/⚠异常；
 *  - 内部判据名（boardSignatureOf 的签名段、countsKey 的三元组、TabCounts 字段
 *    inCount/unread/outCount）= 进/新/出 的原始语义。
 *  签名与判变键是**稳定标识**：改字面会让全部既有基线失效、把「同一状态」判成变化，
 *  进而造成假唤醒/漏唤醒。要改可读性只改展示层，判据层保持原名。 */

/**
 * 计数列取数（2026-11-11 记号可读性改造）：
 * - `待处置 2⚑`（timeline: tab 交回但我未认定；⚑=其中含未答提问）
 * - `未读 3`（我未查看）
 * - `出 1` **仅在 --full** 呈现（默认视图不出现——出向欠账不是「欠我处置」）
 */
/**
 * detail 待处置明细取数（补录三十一追加，2026-11-17 晚实证第二缺口）：
 * ① 全列（单 tab 待处置条数量级小，不构成爆炸面；旧 slice(0,5) 退役）；
 * ② ⚑（kind:提问）置顶；
 * ③ kind 过滤（与 tab_board kind 参数配套；过滤后带 shown/total 账）。
 */
export function detailPendingDeliveries(
	r: TabRecord,
	opts?: { kind?: string },
): { rows: { id: string; kind: string; settledAt?: string; summary?: string }[]; total: number; questions: number } {
	const all = r.pendingDeliveries ?? [];
	const filtered = opts?.kind ? all.filter((d) => d.kind === opts.kind) : all;
	// ⚑提问置顶（稳定排序：提问在前，其余保持原序）
	const rows = [...filtered].sort((a, b) => Number(b.kind === "提问") - Number(a.kind === "提问"));
	return { rows, total: all.length, questions: filtered.filter((d) => d.kind === "提问").length };
}

export function countsCol(r: TabRecord, opts?: { full?: boolean }): string {
	const c = countsOf(r);
	const parts: string[] = [];
	// ⚑=kind 提问（摘要槽一行，不携全文——方案 A）；待处置=契约在身的交回；
	// 未读降级为待处置行修饰（待处置 N（未读 M））；无待处置时未读单列。
	if (c.inQuestions > 0) parts.push(`⚑ ${c.inQuestions}`);
	if (c.inCount > 0) parts.push(`待处置 ${c.inCount}${c.unread > 0 ? `（未读 ${c.unread}）` : ""}`);
	else if (c.unread > 0) parts.push(`未读 ${c.unread}`);
	if (opts?.full && c.outCount > 0) parts.push(`出 ${c.outCount}`);
	return parts.length ? parts.join(" · ") : "—";
}

/** 表头图例（~40 tokens，零 LLM）：让记号自解释，不必回查文档。 */
export const BOARD_LEGEND =
	"图例：待处置=契约在身的交回（未读=其中我未查看） · ⚑=等我回答 · 异常=需查证 · 挂账=已退/无窗行，义务未清 · 正文 tab_history 按需拉取";

/**
 * 三区呈现（补录二十八，2026-11-17 拍板）：明细从「一张混合表」改三区——
 * ① 活窗区：窗口持有（tmux 实窗）的 running 行，与 tmux 一一对应（用户主视图）；
 * ② 挂账区：非窗口持有但有未清义务的行（待处置/未读/⚑/处置欠账）——义务不随
 *    进程消失，但视觉降级（分区隔行 + 相位前缀「挂账·」）；
 * ③ 历史：其余（含无义务的无主快照/无窗快照活跃行），默认折进「历史 N 单」计数行。
 * tmux 不可用或无归属信息 → 保守：全部 running 计活窗区（行为同旧版）。
 */
export function windowHeldLabels(o?: OwnershipSummary): Set<string> | undefined {
	if (!o || !o.available) return undefined;
	return new Set([...(o.windowLabels ?? []), ...(o.unknownLabels ?? [])]);
}

/** 活窗区成员判定：非终态且（running 行须窗口持有；无归属信息时保守全计）。 */
export function isWindowZoneRow(r: TabRecord, windowLabels?: Set<string>): boolean {
	if (r.status === "orphan-snapshot" || mechPhaseOf(r) === "已退") return false;
	if (!windowLabels) return true; // 无归属信息/tmux 不可用：保守（行为同旧版）
	// running 行必须窗口持有才进活窗区；reported 等非终态行仍持窗（消亡者已被标 dead-inferred）
	if (r.status === "running") return windowLabels.has(r.label);
	return true;
}

/**
 * 异常标记所需的最小「窗口持有」判定上下文（补录四十一）。
 * 刻意**不依赖** OwnershipSummary.available——tmux 不可用时 available=false，
 * 但行区仍然保守全计活窗区（`windowHeldLabels` 返回 undefined），此时异常标记
 * 必须同步保守（保持旧行为），否则 tmux 一挂整块 ⚠ 也会消失。两套口径同源。
 */
export interface AnomalyWindowContext {
	/** label → windowId（registry）。 */
	windowIdByLabel: WindowIdByLabel;
	/** tmux 存活 windowId 集合。 */
	aliveWindowIds: Set<string>;
	/** 无 windowId 历史行的第二判定路径（窗口名 + 会话新鲜）。 */
	legacy?: LegacyAliveContext;
}

/**
 * 异常标记的窗口持有前提（补录四十一，2026-11-17 steward 假 ⚠ 查证的修复方向）。
 *
 * **病灶**：看板行 ⚠ 由渲染侧 `r.live.errStreak > 0` 直接驱动（board-core 旧口径），而
 * `live` 统计是 mergeSnapshots 按 label 从**全部**现存快照合并来的——含窗口早已不在的
 * 陈旧快照。于是陈旧快照的 errStreak 外溢到同名新行，活窗行长期显示 `⚠异常`（steward
 * 实测：明细无 ⚠、watchdog pending 为 0，纯渲染侧假告警）。违反「纯异常信号才告警」——
 * 误报会稀释真告警的可信度。
 *
 * **判据（与三区呈现的「活窗区 = 窗口持有」对齐）**：
 *  - 给了窗口上下文且**tmux 可用能判定**：仅当该 label 现持窗（或判据为 unknown 的保守
 *    情形）才认 errStreak；已退/无主快照（orphan-snapshot）/无窗 → 不标。
 *  - 未给窗口上下文（tmux 不可用 / 测试 / 无归属信息）：**保守回退旧行为**（全认）——
 *    tmux 一挂就整块静默比假告警更糟。
 * 口径实现复用 `ownershipVerdict`（与存活核对、reconcile GC、watchdog 同一函数，不漂移）。
 */
export function errStreakHighWaterMark(r: TabRecord, windowCtx?: AnomalyWindowContext): boolean {
	const streak = r.live?.errStreak ?? 0;
	if (streak <= 0) return false;
	if (!windowCtx) return true; // 无归属信息/tmux 不可用：保守（行为同旧版）
	if (r.status === "orphan-snapshot") return false; // 无主快照：进程已不在，errStreak 是残留
	if (mechPhaseOf(r) === "已退") return false; // 已退/已关闭/已消亡：不对外告警
	// 窗口持有前提（unknown = 无从判定 → 保守认，与行区口径一致）
	return ownershipVerdict(r.label, windowCtx.windowIdByLabel, windowCtx.aliveWindowIds, windowCtx.legacy) !== "none";
}

/** 挂账区义务判据：待处置/未读/⚑提问 或处置欠账。 */
function hasRowObligation(r: TabRecord): boolean {
	const c = countsOf(r);
	return c.inCount > 0 || c.unread > 0 || (r.pendingQuestions ?? 0) > 0 || hasDispositionDebt(r);
}

/** 三区划分（纯函数，默认视图 = 活窗区 ∪ 挂账区；历史只进计数行/--full）。 */
export function boardZones(records: TabRecord[], ownership?: OwnershipSummary): {
	live: TabRecord[];
	debt: TabRecord[];
	history: TabRecord[];
} {
	const wl = windowHeldLabels(ownership);
	const live: TabRecord[] = [];
	const debt: TabRecord[] = [];
	const history: TabRecord[] = [];
	for (const r of records) {
		if (!isLiveOrDebtRow(r)) history.push(r);
		else if (isWindowZoneRow(r, wl)) live.push(r);
		else if (r.status === "running" && wl && !hasRowObligation(r)) history.push(r); // 无窗快照活跃行无义务 → 历史
		else debt.push(r);
	}
	return { live, debt, history };
}

/** 全表进/出总计。 */
export function totalsCounts(records: TabRecord[]): TabCounts {
	const t = { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 };
	for (const r of records) {
		const c = countsOf(r);
		t.inCount += c.inCount;
		t.inQuestions += c.inQuestions;
		t.outCount += c.outCount;
		t.unread += c.unread;
	}
	return t;
}

/** 行是否计默认视图（§15 定稿：活窗口行 + 欠账行；欠账判据 = 进 N>0 或处置欠账。
 *  出 N 不单独成行（2026-11-11 对齐定稿：出向欠账只在明细列呈现，历史行归 --all）——
 *  此前的 outCount>0 成行会把 fold 兜底行/造数行拖进默认视图与页脚总计）。
 *  2026-11-11 行集收敛（与计数字段同源，行渲染条件 = 真活跃 ∨ 欠账）：
 *  - dead-inferred（无主台账/投影行，annotateSnapshotRunning 渲染时判定）不渲染；
 *  - orphan-snapshot（无主快照僵尸）不算真活跃，只在欠账时成行；
 *  - 已退/已回执行只在欠账时成行——openItems/pendingQuestions 不再单独成行
 *    （定稿欠账判据只有两条；⚑提问是进 N 的子计数，有提问必有进 N>0）。 */
export function isLiveOrDebtRow(r: TabRecord): boolean {
	if (r.status === "running") return true;
	if (r.status === "dead-inferred") return false;
	const c = countsOf(r);
	if (c.inCount > 0 || c.unread > 0) return true;
	return hasDispositionDebt(r);
}

/**
 * 页脚计数行（§15 定稿：watchdog 搭便车页脚）：`活窗 N · 进 M · 出 K`。
 * 取数域 = 默认视图行（活窗+欠账；isLiveOrDebtRow）——历史/兜底行不进页脚总计
 * （2026-11-11 口径修正：造数/兜底行曾把出 N 拖成全史累加）。周期推送废除——
 * 只在计数变化且 origin 被真实消息唤醒时随页脚呈现。
 */
export function countsLine(records: TabRecord[], opts?: { ownership?: OwnershipSummary; anomalyLabels?: Set<string>; anomalyWindows?: AnomalyWindowContext }): string {
	const zones = boardZones(records, opts?.ownership);
	const view = [...zones.live, ...zones.debt];
	const live = zones.live.length;
	const t = totalsCounts(view);
	const anom = view.filter((r) => isAnomalousRow(r, opts)).length;
	const unread = t.unread > 0 ? `（未读 ${t.unread}）` : "";
	return `[tab 看板] 活窗 ${live} · ⚑ ${t.inQuestions} · 待处置 ${t.inCount}${unread} · 异常 ${anom} · 挂账 ${zones.debt.length}`;
}

/** 计数判变键（§15 定稿）：默认视图域的 活窗+进/出 三元组，计数没变 = 零注入。 */
/** 计数判变键（⑦ 2026-11-21 拍板）：**跨项目汇总键**——活窗/⚑/待处置/异常/挂账
 *  五项并集计数（单项目键退役：单项目变化只重渲对应行，不退回每 tick 全量注入）。
 *  计数没变 = 零注入。 */
export function countsKey(records: TabRecord[], opts?: { ownership?: OwnershipSummary; anomalyLabels?: Set<string>; anomalyWindows?: AnomalyWindowContext }): string {
	const zones = boardZones(records, opts?.ownership);
	const t = totalsCounts([...zones.live, ...zones.debt]);
	const anom = [...zones.live, ...zones.debt].filter((r) => isAnomalousRow(r, opts)).length;
	return `${zones.live.length}|${t.inQuestions}|${t.inCount}|${anom}|${zones.debt.length}`;
}

/** 行异常判定（看板合一口径）：无主快照 / errStreak 高水位（窗口持有前提）/
 *  信号面命中（anomalyLabels）任一成立。 */
/**
 * 全局水位一行（2026-11-21「看板作用域」拍板）：PM 域收窄视图末行的跨项目聚合计数——
 * 只计数不含他项目行明细（水位置观：他项目有沒有事一眼可知，细节按血缘纪律经 route
 * 召集处置，不在本席看板展开）。fullRecords 必须是**未过滤全量行**；空集时不渲染
 * （无信息不刷行）。
 */
export function globalCountsLine(fullRecords: TabRecord[], opts?: { ownership?: OwnershipSummary; anomalyLabels?: Set<string>; anomalyWindows?: AnomalyWindowContext; excludeSessionIds?: ReadonlySet<string> }): string {
	// 本席行排除（2026-11-22 自产 deliver 噪音单）：水位行入唤醒指纹，本席行计入会
	// 自指翻转指纹形成唤醒回路；与 wakeFingerprintOf 的 ownSessionId 过滤同口径。
	const records = opts?.excludeSessionIds?.size
		? fullRecords.filter((r) => !opts!.excludeSessionIds!.has(r.sessionId ?? ""))
		: fullRecords;
	const zones = boardZones(records, opts?.ownership);
	const view = [...zones.live, ...zones.debt];
	const t = totalsCounts(view);
	const anom = view.filter((r) => isAnomalousRow(r, opts)).length;
	return `全局 · 活窗 ${zones.live.length} · ⚑ ${t.inQuestions} · 异常 ${anom} · 挂账 ${zones.debt.length}`;
}

export function isAnomalousRow(r: TabRecord, opts?: { anomalyLabels?: Set<string>; anomalyWindows?: AnomalyWindowContext }): boolean {
	if (r.status === "orphan-snapshot") return true;
	if (opts?.anomalyLabels?.has(r.label)) return true;
	return errStreakHighWaterMark(r, opts?.anomalyWindows);
}

/** 单行在跑统计段逐项值（表格列取数）：缺省 — 由拼接处填。要点/最近工具列已退役（§15 定稿）。 */
function liveCols(live: LiveStat | undefined, nowMs: number): { turns: string; age: string; ctx: string; model: string } {
	if (!live) return { turns: "—", age: "—", ctx: "—", model: "—" };
	const started = Date.parse(live.startedAt ?? "");
	return {
		turns: typeof live.turns === "number" ? `${live.turns}轮` : "—",
		age: Number.isFinite(started) ? fmtDuration(nowMs - started) : "—",
		ctx: typeof live.ctxPercent === "number" ? `${Math.round(live.ctxPercent * 100)}%` : "—",
		model: live.model ?? "—",
	};
}

/**
 * 看板行调用态（单 B #3，2026-11-23 拍板）：回合内且快照报 currentTool 时，
 * 相位列缀「（tool: 摘要首段, 已进行时长）」。数据源 = activity-facts 的
 * currentTool（snapshot.ts tool_execution_start 记录，end 即清）。零 LLM。
 */
export function toolRunningTag(live: LiveStat | undefined, nowMs: number): string {
	const ct = live?.currentTool;
	if (!ct?.startedAt) return "";
	const started = Date.parse(ct.startedAt);
	if (!Number.isFinite(started)) return "";
	const brief = (ct.summary || ct.tool).replace(/\s+/g, " ").slice(0, 30);
	return `（${ct.tool}: ${brief}, ${fmtDuration(nowMs - started)}）`;
}

/**
 * 明细行排序：⚑提问 > 活窗 > 欠账 > 其余（§15：机械计数排序）。 */
function urgencyRank(r: TabRecord): number {
	if ((r.pendingQuestions ?? 0) > 0 || countsOf(r).inQuestions > 0) return 0;
	if (r.status === "running") return 1;
	if (countsOf(r).inCount > 0 || countsOf(r).outCount > 0 || !isPlaceholderDebt(r.openItems)) return 2;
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

/**
 * 看板来源列（补录四十七，默认全纳管）：派遣 / 自有 / 手动 / 手动-attach / 自动。
 * 自动 = 扩展自动认领的窗（type=auto-adopted）；行上带 registryType/registryManual
 * （collectRecords 自 registry 并进来）时按它判，否则退回台账 legacy 的 dispatched 标记。
 */
function sourceLabelOf(r: TabRecord): string {
	const rec = r as TabRecord & {
		registryType?: "attached" | "auto-adopted";
		registryManual?: boolean;
		registrySeat?: { seat: "pm" | "worker"; source: "explicit" | "pinned" | "heuristic" };
	};
	const base =
		rec.registryType === "auto-adopted" ? "自动"
		: rec.registryType === "attached" ? "手动-attach"
		: rec.registryManual ? "手动"
		: r.dispatched ? "派遣" : "自有";
	// 席位来源叠注（席位修复单③）：显式/钉/启发三源一眼可辨；判定失败不叠（诚实留缺）。
	const seatTag = rec.registrySeat ? (rec.registrySeat.source === "explicit" ? "·显席" : rec.registrySeat.source === "pinned" ? "·钉席" : "·启席") : "";
	return `${base}${seatTag}`;
}

/** 席位来源叠注（渲染层相位列后缀；席位修复单③ 三源可辨，判定失败不叠）。 */
function registrySeatTag(r: TabRecord): string {
	const rec = r as TabRecord & { registrySeat?: { source: "explicit" | "pinned" | "heuristic" } };
	if (!rec.registrySeat) return "";
	return rec.registrySeat.source === "explicit" ? "·显席" : rec.registrySeat.source === "pinned" ? "·钉席" : "·启席";
}

/** 固定表头（③④ 2026-11-21 看板合一拍板）：身份→标签→项目（仅异构/steward 视图）→
 *  相位→轮数→龄→ctx→本行状态（右端开放）。列宽按内容动态计算（汉字宽 2）。 */
export const BOARD_TABLE_HEADER = "身份 | 标签 | 项目 | 相位 | 轮数 | 龄 | ctx | 本行状态";

/* ---- 定宽对齐列（④）：汉字宽 2；表头与数据行同宽对齐 ---- */

/** 显示宽度：CJK/全角字符按 2 列计。 */
export function dispWidth(s: string): number {
	let w = 0;
	for (const ch of s) w += ch.charCodeAt(0) > 0xff ? 2 : 1;
	return w;
}

/** 右补空格到目标显示宽度（已超宽则原样返回）。 */
export function padCol(s: string, w: number): string {
	const dw = dispWidth(s);
	return dw >= w ? s : s + " ".repeat(w - dw);
}

/** 身份文本标签机械取自 registry（③）：[本席]/[PM席]/[工人]/[副席]/[认领]；不推断。 */
export type IdentityTag = "本席" | "PM席" | "工人" | "副席" | "认领" | "";

export interface IdentityInput {
	label: string;
	sessionId?: string;
	project?: string;
	dispatched?: boolean;
	registryType?: string;
	registryManual?: boolean;
	registrySeat?: { seat: "pm" | "worker"; source: string };
}

/**
 * 身份标签判定（机械取 registry，纯函数）：判定序 本席 > PM席/工人（seat）>
 * 副席 > 认领（manual/auto-adopted）> 派遣工人 > 空。
 * selfSessionIds：本进程会话 id 集（含 lastSessionId 别名）。
 */
export function identityTagOf(
	r: IdentityInput,
	selfSessionIds?: ReadonlySet<string>,
	deputies?: ReadonlySet<string>,
): IdentityTag {
	if (selfSessionIds?.has(r.sessionId ?? "") || selfSessionIds?.has(r.label)) return "本席";
	const seat = r.registrySeat?.seat;
	if (seat === "pm") return "PM席";
	if (seat === "worker") return "工人";
	if (deputies?.has(r.label)) return "副席";
	if (r.registryType === "auto-adopted" || r.registryType === "attached" || r.registryManual) return "认领";
	if (r.dispatched) return "工人";
	return "";
}

/**
 * 渲染看板（③④⑤ 2026-11-21 看板合一拍板）：统一 [tab 看板]——计数行并集
 * `活窗 N · ⚑ N · 待处置 N · 异常 N · 挂账 N`（steward 视角加 `项目 N`）；
 * 明细 = 定宽对齐列表（身份/标签/项目/相位/轮数/龄/ctx/本行状态），
 * [本席] 固定首行（本行状态恒空）；仅 ⚑/异常/欠账非零项目展开 rollup 行（steward）。
 * 旧 ●/■ fold 判定与「管家看板」常态注入退役（撤入按需 /steward-board）。
 * opts.detail：--detail 模式附回执三字段与 note 全文；opts.debtOnly = --debt 筛选。
 */
export function renderBoard(
	records: TabRecord[],
	opts?: {
		now?: string;
		nowMs?: number;
		recentWindowMs?: number;
		collapse?: boolean;
		detail?: boolean;
		debtOnly?: boolean;
		ownership?: OwnershipSummary;
		projectionDegraded?: string;
		project?: string;
		detailKind?: string;
		/** 身份标签集（registry 机械取）：label → tag；缺省不标身份列（空串）。 */
		identityOf?: (label: string) => IdentityTag;
		/** 项目列：仅异构（多项目）/steward 视图显示。 */
		showProject?: boolean;
		/** steward 视角：计数行加 `项目 N` + rollup 行展开。 */
		stewardView?: boolean;
		/** 异常信号集（watchdog 五信号现扫）；errStreak 窗口前提上下文。 */
		anomalyLabels?: Set<string>;
		anomalyWindows?: AnomalyWindowContext;
		/** 自监控首行数据（本席快照）：undefined = 无首行。 */
		selfRow?: { label?: string; turns?: number; age?: string; ctx?: string; bashBudgetTag?: string };
		/** 拍板单③：序号列数据（tab_board 全量视图）；缺省 = 不显示序号列。 */
		windowIndexByLabel?: Map<string, number>;
	},
): string {
	const nowMs = opts?.nowMs ?? Date.now();
	const prefiltered0 = opts?.project ? records.filter((r) => r.project === opts.project) : records;
	// --debt 筛选（tab_board --debt 取数）：只看有处置欠账者（§15 保留）。
	const prefiltered = opts?.debtOnly ? prefiltered0.filter(hasDispositionDebt) : prefiltered0;
	const zones = boardZones(prefiltered, opts?.ownership);
	const view = [...zones.live, ...zones.debt];
	const live = zones.live.length;
	const t = totalsCounts(view);
	const anomalous = view.filter((r) => isAnomalousRow(r, opts)).length;
	const projects = new Set(view.map((r) => r.project || "?"));
	const showProject = opts?.showProject ?? projects.size > 1;
	const unread = t.unread > 0 ? `（未读 ${t.unread}）` : "";
	const header =
		`[tab 看板] 活窗 ${live} · ⚑ ${t.inQuestions} · 待处置 ${t.inCount}${unread} · 异常 ${anomalous} · 挂账 ${zones.debt.length}` +
		(opts?.stewardView ? ` · 项目 ${projects.size}` : "") +
		(opts?.now ? ` · @ ${opts.now}` : "");
	if (prefiltered.length === 0 && !opts?.selfRow) {
		const o = opts?.ownership;
		const ownershipLine = o
			? o.available
				? ownershipCheckLine(0, 0, o)
				: `存活核对不可用（tmux 不可用；活窗计数保守沿用，未做归属判定）`
			: undefined;
		return (
			`${header}\n  ${BOARD_LEGEND}\n（本会话没有 tab 记录${opts?.project ? `（project 过滤：${opts.project}）` : ""}）` +
			(ownershipLine ? `\n${ownershipLine}` : "") +
			`\n${countsLine(prefiltered, { ownership: opts?.ownership, ...opts })}`
		);
	}
	// 定宽对齐列（④）：先拼原始列，再按各列最大显示宽度补空格（汉字宽 2）。
	const identityOf = opts?.identityOf ?? (() => "" as IdentityTag);
	// 拍板单③：序号列只在提供了 windowIndexByLabel 时出现（tab_board 全量视图）。
	const showIndex = opts?.windowIndexByLabel instanceof Map;
	const indexCol = (label: string): string => {
		if (!showIndex) return "";
		const idx = opts!.windowIndexByLabel!.get(label);
		return idx === undefined ? "—" : String(idx);
	};
	const lc0 = opts?.selfRow;
	interface RowCols {
		index: string;
		identity: string;
		label: string;
		project: string;
		phase: string;
		turns: string;
		age: string;
		ctx: string;
		status: string;
	}
	const rows: RowCols[] = [];
	// [本席] 固定首行：本行状态恒空（模型对自身轮数/ctx 无内感，此行即自监控）。
	if (lc0) {
		rows.push({
			index: indexCol(lc0.label ?? ""),
			identity: "[本席]",
			label: lc0.label ?? "—",
			project: showProject ? "—" : "",
			phase: "—",
			turns: typeof lc0.turns === "number" ? `${lc0.turns}轮` : "—",
			age: lc0.age ?? "—",
			ctx: lc0.ctx ?? "—",
			// bash 预算闸门标记（拍板④）：非零才出现，最小呈现。
			status: lc0.bashBudgetTag ?? "",
		});
	}
	const debtDividerPending = false;
	void debtDividerPending;
	// collapse=false（--full/--detail）：全史展开（历史行仍可查，行为不变）；默认 = 活窗+挂账区。
	const listRows = opts?.collapse === false ? prefiltered : view;
	// 紧急度排序（§15：⚑提问 > 活窗 > 欠账），--full/--detail 同序。
	for (const r of [...listRows].sort((a, b) => urgencyRank(a) - urgencyRank(b))) {
		const lc = liveCols(r.live, nowMs);
		const tag = identityOf(r.label);
		const status = countsCol(r, { full: opts?.collapse === false }) + (isAnomalousRow(r, opts) ? " · ⚠异常" : "") + (r.summary ? ` · ${oneLineN(r.summary, 40)}` : "");
		const phase = `${mechPhaseOf(r)}${mechPhaseOf(r) === "回合内" ? toolRunningTag(r.live, nowMs) : ""}${r.status === "orphan-snapshot" ? "（快照）" : ""}${(r as { registryMissing?: boolean }).registryMissing ? "（投影缺失）" : ""}${registrySeatTag(r)}`;
		rows.push({
			index: indexCol(r.label),
			identity: tag ? `[${tag}]` : "—",
			// 副席标注：项目列隐藏时缀到标签后（标注可见性不随列退役消失）。
			label: showProject ? r.label : r.project?.endsWith("·副席") ? `${r.label}·副席` : r.label,
			project: showProject ? r.project || "?" : "",
			phase,
			turns: lc.turns,
			age: lc.age,
			ctx: lc.ctx,
			status,
		});
	}
	// 列宽 = 各列最大显示宽度（表头参与计量）。
	const headCells = showProject
		? [showIndex ? "序号" : "", "身份", "标签", "项目", "相位", "轮数", "龄", "ctx", "本行状态"].filter(Boolean)
		: [showIndex ? "序号" : "", "身份", "标签", "相位", "轮数", "龄", "ctx", "本行状态"].filter(Boolean);
	const cellOf = (row: RowCols, i: number): string => {
		const all = [row.index, row.identity, row.label, row.project, row.phase, row.turns, row.age, row.ctx, row.status];
		const slim = [row.index, row.identity, row.label, row.phase, row.turns, row.age, row.ctx, row.status];
		const picked = (showProject ? all : slim).filter((_, j) => (j === 0 ? showIndex : true));
		return picked[i];
	};
	const widths = headCells.map((h, i) => Math.max(dispWidth(h), ...rows.map((row) => dispWidth(cellOf(row, i)))));
	const renderCols = (cells: string[]): string => cells.map((c, i) => padCol(c, widths[i])).join(" | ").trimEnd();
	const lines: string[] = [header, `  ${BOARD_LEGEND}`, renderCols(headCells)];
	for (const row of rows) lines.push(renderCols(headCells.map((_, i) => cellOf(row, i))));
	// ⚑/异常/欠账非零项目 rollup 行（仅 steward 视角展开；零项项目 rollup 行不出现）。
	const rollup = new Map<string, { flag: number; anom: number; debt: number }>();
	if (opts?.stewardView) {
		for (const r of view) {
			const k = r.project || "?";
			const e = rollup.get(k) ?? { flag: 0, anom: 0, debt: 0 };
			const c = countsOf(r);
			e.flag += c.inQuestions;
			if (isAnomalousRow(r, opts)) e.anom++;
			if (zones.debt.includes(r)) e.debt++;
			rollup.set(k, e);
		}
		for (const [k, e] of [...rollup.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
			if (e.flag === 0 && e.anom === 0 && e.debt === 0) continue;
			const seg = [e.flag > 0 ? `⚑ ${e.flag}` : "", e.anom > 0 ? `异常 ${e.anom}` : "", e.debt > 0 ? `欠账 ${e.debt}` : ""].filter(Boolean).join(" · ");
			lines.push(`  · ${k}：${seg}`);
		}
	}
	if (opts?.detail) {
		for (const r of listRows) {
			if (r.outcome) lines.push(`    ${r.label} Outcome: ${r.outcome.replace(/\s+/g, " ").trim()}`);
			if (r.changes) lines.push(`    ${r.label} Changes: ${r.changes.replace(/\s+/g, " ").trim()}`);
			if (r.openItems && !isPlaceholderDebt(r.openItems)) lines.push(`    ${r.label} Open items: ${r.openItems.replace(/\s+/g, " ").trim()}`);
			if (r.pendingDeliveries && r.pendingDeliveries.length > 0) {
				// 补录三十一追加：全列 + ⚑提问置顶 + kind 过滤（过滤后带 shown/total 账）
				const dp = detailPendingDeliveries(r, opts?.detailKind ? { kind: opts.detailKind } : undefined);
				const kindNote = opts?.detailKind ? `（kind=${opts.detailKind}：${dp.rows.length}/${dp.total}）` : `×${dp.rows.length}`;
				lines.push(
					`    ${r.label} 待处置${kindNote}: ${dp.rows
						.map((d) => `${d.kind === "提问" ? "⚑" : ""}${d.id}（kind:${d.kind}${d.summary ? ` · ${d.summary}` : ""}）`)
						.join(" · ")}`,
				);
				if (opts?.detailKind && dp.rows.length < dp.total) {
					lines.push(`    另有 ${dp.total - dp.rows.length} 条非 kind=${opts.detailKind} 待处置（--detail 不带 kind 过滤查看）`);
				}
			}
			if (r.note) {
				const stale = noteStale(r.noteUpdatedAt, nowMs);
				lines.push(`    ${r.label} Note${stale ? "（已超 7 天未更新，可能过期）" : ""}: ${oneLineN(r.note, 200)}`);
			}
		}
	}
	if (zones.history.length > 0 && opts?.collapse !== false) {
		lines.push(`…历史 ${zones.history.length} 单（--full 或 /portfolio 展开）`);
	}
	if (opts?.ownership) {
		const o = opts.ownership;
		lines.push(
			o.available
				? ownershipCheckLine(zones.live.length, zones.debt.length, o)
				: `存活核对不可用（tmux 不可用；活窗计数保守沿用，未做归属判定）`,
		);
	}
	if (opts?.projectionDegraded) lines.push(`事件投影不可用（${opts.projectionDegraded}）：读数回退旧台账口径，未虚计`);
	lines.push(countsLine(prefiltered, { ownership: opts?.ownership, ...opts }));
	return lines.join("\n");
}


/**
 * 存活核对行（补录二十八三区对齐）：活窗区 N = 窗口持有 N（tmux 实窗，一一对应）；
 * 快照活跃/无主快照/台账死账不再与活窗计数硬凑一个「=」，各域单列；挂账行单列。
 */
function ownershipCheckLine(liveCount: number, debtCount: number, o: OwnershipSummary): string {
	return (
		`存活核对：活窗区 ${liveCount} = 窗口持有 ${o.window}（tmux 实窗）${o.unknown > 0 ? ` + 未判定 ${o.unknown}（保守计活窗区）` : ""}` +
		` · 挂账行 ${debtCount}` +
		` · 快照活跃 ${o.fresh}（无窗，不计活窗区）` +
		` · 无主快照 ${o.orphaned}${o.deadInferred > 0 ? ` + 台账死账 ${o.deadInferred}` : ""}（不计活窗区）`
	);
}

/** N 字单行截断。 */
function oneLineN(s: string, max: number): string {
	const one = s.replace(/\s+/g, " ").trim();
	return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

/** 120 字单行（时间线/事件摘要用）。 */
function oneLine(s: string): string {
	return oneLineN(s, 120);
}

/** 搭便车判变状态：默认视图域（isLiveOrDebtRow）的 label→进/出计数（2026-11-11 收敛，勿回退全表域）。 */
export function countsStateOf(records: TabRecord[], opts?: { ownership?: OwnershipSummary }): Map<string, TabCounts> {
	const zones = boardZones(records, opts?.ownership);
	return new Map([...zones.live, ...zones.debt].map((r) => [r.label, countsOf(r)]));
}

/**
 * 搭便车行级浓缩（§5/§8 定稿，2026-11-11 用户拍板）：注入内容 = **默认视图全量**——
 * 活窗行 + 欠账行逐行呈现（无折叠无省略：折叠导致漏行，漏行导致漏察觉；行数膨胀的
 * 正确响应是清僵尸 tab/造数污染，不是砍信息），每行
 * `[+/-]label · 机械相位 · 轮次 · 运行龄 · ctx水位 · 进N[⚑]/出K`。
 * 变化归因：prev 给出时，进/出计数较上次上涨或新进视图的行标 `+`、下跌的行标 `-`、
 * 退出视图（退场/归零）的 label 单独 `-label` 行；prev 缺省（会话首推）纯呈现不标注。
 * 只读投影元数据（相位/轮次/龄/水位/进出来自 counts/live，不读正文——红线）。
 * 无任何活窗且无欠账时单行 `活窗 0 · 无欠账`。周期推送退役：只挂 input 事件判变注入。
 */
export function countsRoster(
	records: TabRecord[],
	prev?: Map<string, TabCounts>,
	opts?: {
		nowMs?: number;
		anomalyLabels?: Set<string>;
		usurge?: string[];
		ownership?: OwnershipSummary;
		/** 异常标记的窗口持有前提（补录四十一；缺省 = 保守全认，行为同旧版）。 */
		anomalyWindows?: AnomalyWindowContext;
		/** 身份标签集（registry 机械取，③）：label → tag；缺省不标。 */
		identityOf?: (label: string) => IdentityTag;
		/** 自监控首行（③）：[本席] 固定首行，本行状态恒空。 */
		selfRow?: { label?: string; turns?: number; age?: string; ctx?: string };
	},
): string {
	const nowMs = opts?.nowMs ?? Date.now();
	const zones = boardZones(records, opts?.ownership);
	const view = [...zones.live, ...zones.debt];
	if (view.length === 0 && !opts?.selfRow) return countsLine(records, opts);
	const line0 = countsLine(records, opts);
	const lines: string[] = [line0, `  ${BOARD_LEGEND}`];
	// [本席] 自监控首行（③）：模型对自身轮数/ctx 无内感，此行即自监控。
	const sr = opts?.selfRow;
	if (sr) {
		lines.push(
			`[本席] ${sr.label ?? "—"} · 相位 — · ${typeof sr.turns === "number" ? `${sr.turns}轮` : "—"} · ${sr.age ?? "—"} · ${sr.ctx ?? "—"} · —`,
		);
	}
	for (const r of [...view].sort((a, b) => urgencyRank(a) - urgencyRank(b))) {
		const lc = liveCols(r.live, nowMs);
		// 异常标记（看板推送口径 v2 · S6，双面可见）：信号面命中或快照自报 errStreak
		// 都算异常态；异常细节本身由 watchdog 推送（不是正文）。
		// 补录四十一：errStreak 一路加**窗口持有前提**（`errStreakHighWaterMark`）——陈旧/无窗
		// 快照的 errStreak 不计，与三区「活窗区=窗口持有」对齐；信号面命中（watchdog 现扫
		// 活信号）本就有存活核对，不再二次门禁。
		const anom =
			opts?.anomalyLabels?.has(r.label) || errStreakHighWaterMark(r, opts?.anomalyWindows)
				? " · ⚠异常"
				: "";
		// 机械摘要（v2 · S3）：回复正文首非空行截断 ~40 字，零 LLM；正文本身不推送
		const sum = r.summary ? ` · ${oneLineN(r.summary, 40)}` : "";
		// 记号可读性改造：去掉行首 +/-（相位列已表状态）；出 N 不推送（只 --full 明细）
		const cc = countsCol(r);
		const tag = opts?.identityOf?.(r.label);
		const head = tag ? `[${tag}] ` : "";
		lines.push(
			`${head}${r.label} (${r.project || "?"}) · ${mechPhaseOf(r)} · ${lc.turns} · ${lc.age} · ${lc.ctx}${cc === "—" ? "" : ` · ${cc}`}${anom}${sum}`,
		);
	}
	return lines.join("\n");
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

/* ---------------- 查询结果限量（补录三十一：查询工具结果爆炸治理，2026-11-17 拍板） ---------------- */

/** portfolio full 视图默认限量（按 recency 倒序取最新）。 */
export const PORTFOLIO_FULL_LIMIT_DEFAULT = 50;
/** portfolio full 视图单次封顶（超限报错，提示改用筛选/真源考古）。 */
export const PORTFOLIO_FULL_LIMIT_CAP = 500;
/** tab_board full 展开默认限量。 */
export const BOARD_FULL_LIMIT_DEFAULT = 100;
/** tab_board full 展开单次封顶。 */
export const BOARD_FULL_LIMIT_CAP = 500;
/** portfolio 单字段（Outcome/Changes/Open items）截断长度；全文由 tab_history/events.jsonl 兜底。 */
export const PORTFOLIO_FIELD_CAP = 120;

/** limit 解析：缺省取默认；>cap 报错（提示改用筛选或真源考古）；<=0 报错。 */
export function resolveFullLimit(limit: number | undefined, dflt: number, cap: number): number {
	if (limit == null) return dflt;
	if (!Number.isFinite(limit) || limit <= 0) throw new Error(`limit 必须是正整数（got ${limit}）`);
	if (limit > cap) throw new Error(`limit ${limit} 超过单次封顶 ${cap}；请改用 tab/status/debt/since 筛选缩小范围，或 grep 事件日志（events.jsonl）/处置台账做全量考古`);
	return Math.floor(limit);
}

/** since 解析：缺省 undefined；非法日期报错。 */
export function parseSinceParam(since: string | undefined): number | undefined {
	if (since == null) return undefined;
	const t = Date.parse(since);
	if (!Number.isFinite(t)) throw new Error(`since 不是可解析的 ISO 日期：${since}`);
	return t;
}

/** 行 recency（限量排序用）：lastAt ?? exitedAt ?? closedAt ?? deadAt ?? orphanAt ?? ""。 */
export function recencyOf(r: TabRecord): string {
	return r.lastAt || r.exitedAt || r.closedAt || r.deadAt || r.orphanAt || "";
}

/** 单字段截断：超长截到 cap 字并以「…(N chars)」带账。 */
export function truncatePortfolioField(s: string | undefined, cap = PORTFOLIO_FIELD_CAP): string | undefined {
	if (s == null) return undefined;
	const one = s.replace(/\s+/g, " ").trim();
	return one.length > cap ? `${one.slice(0, cap)}…(${one.length} chars, 全文 tab_history 定点拉取)` : one;
}

/**
 * full 展开限量（tab_board 用）：活窗/欠账行全保留，历史（已结）行按 recency 倒序
 * 取最新 limit 条；since 只作用于历史行（活窗/欠账是现务，不过滤）。
 * 返回 rows（应渲染全集）+ total/shown（历史行 筛后总数/实显数，供限量带账行）。
 */
export function boundHistoryRows(
	records: TabRecord[],
	opts: { limit: number; since?: string },
): { rows: TabRecord[]; total: number; shown: number } {
	const keep: TabRecord[] = [];
	const hist: TabRecord[] = [];
	for (const r of records) {
		if (isLiveOrDebtRow(r) || (r.pendingQuestions ?? 0) > 0) keep.push(r);
		else hist.push(r);
	}
	const sinceTs = parseSinceParam(opts.since);
	const pool = sinceTs == null ? hist : hist.filter((r) => {
		const rt = Date.parse(recencyOf(r));
		return Number.isFinite(rt) && rt >= sinceTs;
	});
	pool.sort((a, b) => recencyOf(b).localeCompare(recencyOf(a)));
	const shown = pool.slice(0, opts.limit);
	return { rows: [...keep, ...shown], total: pool.length, shown: shown.length };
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
 *
 * 补录三十一（查询结果爆炸治理，2026-11-17 拍板）：opts.full=false 时默认视图收敛为
 * 工作集（在跑 + 欠账 + 待答），其余历史折进 history 计数；full=true 展开历史但受
 * limit（默认 50，封顶 500，超限抛错）与 since 约束，按 recency 倒序取最新。
 * opts 缺省 = 旧签名全量行为（既有调用/测试不劣化）；工具层显式传 full=false。
 * status/debt 筛选两种模式都生效（语义与 tab_board 同名参数对齐）。
 * 单字段截断：Outcome/Changes/Open items 默认 120 字（fieldCap 可调）。
 */
export function portfolioView(
	records: TabRecord[],
	events: TabTimelineEvent[],
	now?: string,
	dispositions?: DeliveryRecord[],
	opts?: { full?: boolean; limit?: number; since?: string; status?: string; debt?: boolean; fieldCap?: number },
): { generatedAt: string; summary: Record<TabStatus, number> & { total: number; pendingQuestions: number }; tabs: PortfolioTab[]; history?: { total: number; shown: number }; bounds?: { mode: "workset" | "full"; limit?: number; since?: string; fieldCap: number } } {
	const full = opts?.full ?? true; // 缺省 = 旧全量行为（工具层显式传 false 走工作集）
	const fieldCap = opts == null ? undefined : (opts.fieldCap ?? PORTFOLIO_FIELD_CAP); // 旧签名不截字段（兼容）
	// status/debt 筛选（两模式同生效）
	let pool = records;
	if (opts?.status) pool = pool.filter((r) => r.status === opts.status);
	if (opts?.debt === true) pool = pool.filter(hasDispositionDebt);
	let historyTotal = pool.length;
	if (!full) {
		// 工作集：在跑 + 欠账 + 待答（口径同 isLiveOrDebtRow + pendingQuestions）；
		// 历史计数 = 被折掉的总数（筛后 - 工作集）
		const work = pool.filter((r) => isLiveOrDebtRow(r) || (r.pendingQuestions ?? 0) > 0);
		historyTotal = pool.length - work.length;
		pool = work;
	} else if (opts != null) {
		// full 展开限量：recency 倒序 + since 过滤 + limit 截取（opts 缺省 = 旧行为不限量）
		const lim = resolveFullLimit(opts.limit, PORTFOLIO_FULL_LIMIT_DEFAULT, PORTFOLIO_FULL_LIMIT_CAP);
		const sinceTs = parseSinceParam(opts.since);
		const sorted = [...pool].sort((a, b) => recencyOf(b).localeCompare(recencyOf(a)));
		const filtered = sinceTs == null ? sorted : sorted.filter((r) => {
			const rt = Date.parse(recencyOf(r));
			return Number.isFinite(rt) && rt >= sinceTs;
		});
		historyTotal = filtered.length;
		pool = filtered.slice(0, lim);
	}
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
	const tabs: PortfolioTab[] = pool.map((r) => {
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
			...(fieldCap != null && r.outcome ? { outcome: truncatePortfolioField(r.outcome, fieldCap) } : r.outcome ? { outcome: r.outcome } : {}),
			...(fieldCap != null && r.changes ? { changes: truncatePortfolioField(r.changes, fieldCap) } : r.changes ? { changes: r.changes } : {}),
			...(fieldCap != null && r.openItems ? { openItems: truncatePortfolioField(r.openItems, fieldCap) } : r.openItems ? { openItems: r.openItems } : {}),
			...(r.pendingQuestions ? { pendingQuestions: r.pendingQuestions } : {}),
			...(r.deliveries ? { deliveries: r.deliveries } : {}),
			timeline: buckets.get(r.label) ?? [],
		};
	});
	const base = {
		generatedAt: now ?? new Date().toISOString(),
		summary: { total: pool.length, running: counts.running, reported: counts.reported, exited: counts.exited, closed: counts.closed, "dead-inferred": counts["dead-inferred"], "orphan-snapshot": counts["orphan-snapshot"], pendingQuestions: pending },
		tabs,
	};
	if (opts == null) return base; // 旧签名调用：不加限量字段、不截字段
	return {
		...base,
		history: { total: historyTotal, shown: pool.length },
		bounds: { mode: full ? ("full" as const) : ("workset" as const), ...(full ? { limit: resolveFullLimit(opts.limit, PORTFOLIO_FULL_LIMIT_DEFAULT, PORTFOLIO_FULL_LIMIT_CAP) } : {}), ...(opts.since ? { since: opts.since } : {}), fieldCap: fieldCap ?? PORTFOLIO_FIELD_CAP },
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
/**
 * 基线喂料剥段（机械蒸发 1a）：上一张卡里的【丢弃】段条目已核销——不再分拣、
 * 不再喂给下一届（丢弃即蒸发，不永驻坟场）；机械附录【文件清单】每届重算，
 * 也不继承。其余段（含约束与决策）原样进累积基线。
 */
export const EVAPORATED_SECTIONS = ["丢弃", "文件清单"] as const;

/** 从上一张卡剥掉已蒸发段，返回喂料基线（无上一张卡/剥完为空 → undefined）。 */
export function extractSkeletonBaseline(previousCard?: string): string | undefined {
	const card = previousCard?.trim();
	if (!card) return undefined;
	const kept = card
		.split(/(?=【)/)
		.filter((section) => {
			const head = section.match(/^【([^】]+)】/)?.[1];
			return !head || !(EVAPORATED_SECTIONS as readonly string[]).includes(head);
		})
		.join("")
		.trim();
	return kept || undefined;
}

export function skeletonInstructions(previousCard?: string): string {
	const baseline = extractSkeletonBaseline(previousCard);
	const prev = baseline
		? `\n\n## 上一张压缩看板（累积基线）\n逐条分拣其条目：仍要动的留工作台（措辞有更新，禁原样照抄）、已固化/已交付的毕业（留指针）、不再相关的丢弃（附理由）。上一张卡的【丢弃】段已机械蒸发，不在基线里。输出全量合并后的卡，不是增量。\n---\n${baseline}\n---`
		: "";
	// v3 质量单（2026-11-23 用户实测：unified 摘要不如 /compact 保真）：
	// ① 结构对齐 /compact——新增 进度（已完成/进行中/受阻三态）/下一步（编号行动项）/
	//    关键上下文（硬坐标）三段；② 红线写进 prompt：硬坐标 verbatim、禁多条异质
	//    信息压进一个长句、宁长勿丢。
	return `你在为一次上下文压缩担任“分拣员”：把候选内容逐条分拣申报去向，填入固定骨架。严格按以下八段输出，段序固定；【主线】【进度】必填；其余段没有内容就整段省略（不要输出空段标题）。这是全量合并卡，不是本次增量。无申报去向的内容不得入卡；禁止把上一张卡的条目原样抄写进来。

三条质量红线（优先级高于字数限制）：
1. 文件路径、commit SHA、函数名、报错原文、窗口/会话 id 等硬坐标必须逐字保留（verbatim），不得改写或省略；
2. 禁止把多条不同性质的信息压进同一个长句——一条只说一件事，一事一行；
3. 宁可摘要长一点，不可丢决策依据：被否方案及否决理由、拍板语义、验证结论都保留。

【主线】阶段弧线：①一句话这几轮在干什么、走到哪 ②当前讨论线头 ③用户悬而未决的意图（提了但还没落实/没答的）。总长 ≤150 字。
【进度】已完成/进行中/受阻 三态，逐项一行可追责：
- 已完成：[x] 条目（含 commit SHA/验证结论，如测试数）
- 进行中：[ ] 条目（当前正在做什么、断在哪一步）
- 受阻：什么挡住了、为什么（如无则整段省略受阻部分）
【工作台】近期真要动的事项（原“挂账”）——只有近期确实会动手的才留，每条一条，写明下一步动作。对账心态：BACKLOG 有而对话无进展的标“（对话无进展）”。
【约束与决策】用户约束/偏好/红线（用户原话级，不归约）与关键决策（含被否方案及否决理由），一事一行。本段条目默认全量保留——唯一「禁自动出清」的段；确需移出（毕业/丢弃）必须显式说明被取代或失效。
【下一步】编号行动项（1. 2. 3.…），按执行顺序，每项一句话说清做什么。
【关键上下文】继续工作所需的数据/参照：项目路径、分支、commit、看板/session 坐标、环境差异等硬坐标。
【毕业】离开卡片、固化进文件的条目（原“决定/偏好/线索”合并）：已交付的决定只留方向+一句理由+commit/文件指针；用户偏好毕业进章程，写成“待写 AGENTS.md: <一句话>”；线索只留指针（正本在哪）。注意：本管线没有写文件的工具权限，“当场固化”以明确的“待写 <文件>: <内容>”待写清单呈现，由下回合执行落盘。
【丢弃】本轮决定不再保留的内容 + 一句丢弃理由（已过时/已由文件承载/噪声）。

不要输出任何其他内容（无开场白、无结尾、无 markdown 代码块）。${prev}`;
}

/* ------------------------------------------------------------------ */
/* 分拣员机械审计（补录三第 4 条：判断软、审计硬）                        */
/* ------------------------------------------------------------------ */

/** v2 骨架段名（段序固定；工作台/毕业/丢弃为三去向段，约束与决策为全量保留段；
 *  v3 质量单 2026-11-23：新增 进度/下一步/关键上下文 三段，对齐 pi 内置 /compact
 *  的信息保真结构——Goal/Progress(Done/In Progress/Blocked)/Key Decisions/Next
 *  Steps/Critical Context）。 */
export const SKELETON_SECTIONS = ["主线", "进度", "工作台", "约束与决策", "下一步", "关键上下文", "毕业", "丢弃"] as const;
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
	/** 上一届【丢弃】段与被机械蒸发条目之外的旧卡条目在新卡三去向段**找不到任何相似着落**
	 *  的清单（已容忍措辞改写）；这些条目已以 `⚠️内容丢失` 标注在卡内（可见、可追溯，
	 *  防静默蒸发旧记忆），调用方只记诊断日志。 */
	violations: string[];
	/** 毕业指针超 7 天未处置、标 ⚠️超期沉底 的条目数（TTL 机械兜底）。 */
	expiredCount: number;
	/** 失败原因分类（补录三十三③）：`empty-claim` = 取料非空而卡片自称对话为空（空卡）。
	 *  调用方据此产显式声明骨架而非 clamp 那张误导文本。 */
	failure?: "empty-claim" | "format";
}

interface SkeletonParsed {
	sections: Partial<Record<SkeletonSection, string[]>>;
	/** 原样行（含段头），用于标注后重组。 */
	lines: { head: SkeletonSection; text: string }[];
}

function normalizeEntry(line: string): string {
	return line
		.replace(/^[-*•\s]+/, "")
		.replace(/\s*⚠️(?:超期沉底|内容丢失[^\s]*)\s*$/, "")
		.trim();
}

/**
 * 措辞相似度判据（2026-11-11 拍板「判断软、审计硬，但审计不得与 prompt 自相矛盾」）：
 * 填槽 prompt 明确要求「措辞有更新，禁原样照抄」，故 ③ 去向核对**不能只做精确字符串
 * 比对**（模型改写措辞即被误报「旧卡条目未申报去向」——/unified 实测多条假违规）。
 * 判据：归一化后①相等；②互相包含且较短方 ≥4 字；③公共前缀 ≥8 字；④字符二元组
 * Dice 重叠 ≥ 阈值（默认 0.45）。任一命中即视为「有着落」；全不命中才是真丢条。
 */
export const ENTRY_SIMILARITY_MIN = 0.45;

function skeletonGrams(s: string): Set<string> {
	const t = s.replace(/[\s\p{P}]/gu, "");
	const out = new Set<string>();
	for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
	return out;
}

/** 字符二元组 Dice 系数（0..1）。 */
export function bigramDice(a: string, b: string): number {
	const A = skeletonGrams(a);
	const B = skeletonGrams(b);
	if (A.size === 0 || B.size === 0) return 0;
	let inter = 0;
	for (const g of A) if (B.has(g)) inter++;
	return (2 * inter) / (A.size + B.size);
}

/** 两条条目是否「同一件事的两种措辞」（任一宽松判据命中即视为有着落）。 */
export function entriesSimilar(a: string, b: string, threshold = ENTRY_SIMILARITY_MIN): boolean {
	const na = a.replace(/[\s\p{P}]/gu, "");
	const nb = b.replace(/[\s\p{P}]/gu, "");
	if (!na || !nb) return false;
	if (na === nb) return true;
	if ((na.includes(nb) || nb.includes(na)) && Math.min(na.length, nb.length) >= 4) return true;
	let prefix = 0;
	while (prefix < na.length && prefix < nb.length && na[prefix] === nb[prefix]) prefix++;
	if (prefix >= 8) return true;
	return bigramDice(na, nb) >= threshold;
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

/** 机械审计可选参数（补录三十三③：取料交叉核对）。 */
export interface SkeletonAuditOptions {
	/** 本次压缩取到的原料条数（preparation 两窗口合计）。>0 而卡片声称对话为空 → 判失败。 */
	materialCount?: number;
}

/**
 * 卡片自述「对话为空」的机械识图（仅在 materialCount > 0 时才用；宽容命中即判，
 * 宁可多报一个降级也不让空卡静静落盘）。
 */
const EMPTY_CLAIM_RE = /(对话|上下文|本轮|会话)(内容)?\s*(为|是)?\s*空|无任何(用户消息|对话)|没有(任何)?(可摘要|对话)(内容)?|(对话|内容|输入)为空/;
export { EMPTY_CLAIM_RE };

/**
 * 机械审计（补录三第 4 条 + 第 5 条 TTL 兜底）：
 * ① 格式：主线段缺失/为空，或三去向段全缺 → 分拣失败（ok=false，降级骨架空）。
 * ② 陈账检查已撤销（改进族 2026-11-21 拍板：时间盲+指导意义弱）；保鲜交还出处
 *    申报纪律（禁原样照抄+全量合并）与毕业 TTL。
 * ③ 防丢核对（措辞宽容）：旧卡条目在新卡三去向段**找不到相似着落**才计入 violations，
 *    并以 `⚠️内容丢失` 标注回卡内（判断软：改写措辞算着落；审计硬：真丢条必须可见，
 *    防静默蒸发旧记忆）。上一届【丢弃】段条目与毕业超期被蒸发条目豁免。
 * ④ TTL：毕业段指针带 (YYYY-MM-DD) 且超 7 天 → 标 ⚠️超期沉底（沉底候选）。
 * ⑤ 取料交叉核对（补录三十三③）：`materialCount > 0`（确实取到了料）而卡片
 *    主线仍声称「对话为空」→ 取料口径再错或模型偷懒，判分拣失败（降级 clamp）。
 */
export function auditSkeleton(
	newText: string,
	prevText?: string,
	now: Date = new Date(),
	opts?: SkeletonAuditOptions,
): SkeletonAudit {
	const fresh = parseSkeleton(newText);
	const mainline = (fresh.sections["主线"] ?? []).join(" ").trim();
	if (!mainline) {
		return { ok: false, reason: `主线段缺失或为空`, skeleton: "", violations: [], expiredCount: 0, failure: "format" };
	}
	// ⑤ 取料非空而卡片自称「对话为空」→ 空卡（补录三十三③）；先于三去向判定，
	// 因空卡往往连去向段都是「无」，避免被后续判据误归为格式问题。
	if ((opts?.materialCount ?? 0) > 0 && EMPTY_CLAIM_RE.test(mainline)) {
		return {
			ok: false,
			reason: `取料 ${opts?.materialCount} 条但主线声称对话为空（空卡）`,
			skeleton: "",
			violations: [],
			expiredCount: 0,
			failure: "empty-claim",
		};
	}
	// v3（2026-11-23 质量单）：去向段扩为新老合集——进度/下一步/关键上下文 三段
	// 也算实质内容（对齐 /compact 的 Progress/Next Steps/Critical Context）；
	// 全缺仍判分拣失败（降级 clamp，内容不丢）。
	const dest = (["进度", "工作台", "约束与决策", "下一步", "关键上下文", "毕业", "丢弃"] as const).some(
		(s) => (fresh.sections[s] ?? []).length > 0,
	);
	if (!dest) {
		return { ok: false, reason: `去向段（进度/工作台/约束与决策/下一步/关键上下文/毕业/丢弃）全缺`, skeleton: "", violations: [], expiredCount: 0, failure: "format" };
	}

	// ③ 去向核对（措辞宽容，防丢核对）：旧卡三去向条目在新卡全部去向中找「相似着落」——
	// 精确比对会与 prompt 的「禁原样照抄」自相矛盾（改写即假违规）。找不到着落
	// 的才记违规，并以 ⚠️内容丢失 标注回卡内（可见、可追溯；不再只靠 stderr 日志）。
	const violations: string[] = [];
	if (prevText) {
		const prevParsed = parseSkeleton(prevText);
		// 机械蒸发豁免（改进族 1c）：上一届【丢弃】段条目已核销、不再要求着落；
		// 新卡组装前已剔除毕业超期条目（clampSkeleton），新卡三去向里找不到它们的
		// 着落是蒸发的预期结果，不是丢条——两者都豁免，否则机械蒸发自己触发 ⚠️。
		const evaporatedKeys = new Set(
			(prevParsed.sections["丢弃"] ?? [])
				.map(normalizeEntry)
				.filter((k) => k.length > 0),
		);
		const newKeys = (["工作台", "约束与决策", "毕业", "丢弃"] as const)
			.flatMap((s) => (fresh.sections[s] ?? []).map(normalizeEntry))
			.filter((k) => k.length > 0);
		for (const s of ["工作台", "约束与决策", "毕业", "丢弃"] as const) {
			for (const entry of prevParsed.sections[s] ?? []) {
				const key = normalizeEntry(entry);
				if (!key) continue;
				if (isExpiredPointer(key, now)) continue; // 毕业 TTL 蒸发豁免
				if (evaporatedKeys.has(key)) continue; // 上一届已申报丢弃的条目
				if (newKeys.some((n) => entriesSimilar(key, n))) continue;
				violations.push(`旧卡【${s}】条目未见去向: ${key}`);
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

	// 重组：逐行标注（超期；已带 ⚠️ 的行不重复标）
	const out: string[] = [];
	for (const { head, text: line } of fresh.lines) {
		let rendered = line;
		if (head === "工作台" || head === "毕业") {
			const key = normalizeEntry((line.match(/^【[^】]+】\s*(.*)$/)?.[1] ?? line) || "");
			const marks: string[] = [];
			if (head === "毕业" && expired.has(key)) marks.push("⚠️超期沉底");
			if (marks.length && !line.includes("⚠️")) rendered = `${line} ${marks.join("")}`;
		}
		out.push(rendered);
	}
	if (violations.length > 0) {
		// 卡内标注（2026-11-11）：判「去向缺失」的旧条目可见、可追溯，不静默丢弃
		out.push("【工作台】");
		for (const v of violations) out.push(`- ${v.replace(/^旧卡【[^】]+】条目未见去向:\s*/, "")} ⚠️内容丢失（旧卡条目在新卡无着落，需人工确认）`);
	}
	return { ok: true, skeleton: out.join("\n"), violations, expiredCount };
}

/**
 * 有界双保险之二：渲染端截断——空段整段省略、单行 clamp、线索段封顶 8 条。
 * 机械蒸发 1b：毕业段条目超期（isExpiredPointer，EXPIRE_DAYS=7）在卡组装落盘前
 * 机械剔除（零 LLM）——此前只标 ⚠️超期沉底、永沉坟场，现在真正毕业。
 * 约束与决策段禁自动出清（唯一例外段），不做任何机械剔除。
 */
export function clampSkeleton(text: string, now: Date = new Date()): string {
	const out: string[] = [];
	for (const section of text.split(/(?=【)/)) {
		const lines = section.split("\n").map((l) => l.trim()).filter((l) => l);
		if (lines.length === 0) continue;
		// 段头可能与首条同线（“【决定】决定1”）：拆开，内容并入条目
		const headMatch = lines[0].match(/^(【[^】]*】)\s*(.*)$/);
		if (!headMatch) continue;
		const head = headMatch[1];
		let body = (headMatch[2] ? [headMatch[2], ...lines.slice(1)] : lines.slice(1)).map((l) => clampLine(l));
		if (head === "【毕业】") {
			body = body.filter((l) => !isExpiredPointer(l, now));
		}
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
const SKELETON_SECTION_CAPS: Record<string, number> = { "【主线】": 3, "【进度】": 18, "【工作台】": 12, "【约束与决策】": 16, "【下一步】": 12, "【关键上下文】": 12, "【毕业】": 12, "【丢弃】": 12 };

function clampLine(line: string, max = 200): string {
	return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

/* ------------------------------------------------------------------ */
/* 文件清单机械附录（改进族 3b，仿 pi 内核 computeFileLists）             */
/* ------------------------------------------------------------------ */

export interface FileOps {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export function createFileOps(): FileOps {
	return { read: new Set(), written: new Set(), edited: new Set() };
}

/** 从 assistant 消息的工具调用块提取 read/write/edit 文件操作（对齐 pi 内核 extractFileOpsFromMessage）。 */
export function extractFileOpsFromMessage(message: unknown, fileOps: FileOps): void {
	const m = message as { role?: string; content?: unknown } | undefined;
	if (!m || m.role !== "assistant" || !Array.isArray(m.content)) return;
	for (const block of m.content) {
		if (typeof block !== "object" || block === null) continue;
		const b = block as { type?: string; name?: string; arguments?: Record<string, unknown> };
		if (b.type !== "toolCall" || !b.name) continue;
		const path = typeof b.arguments?.path === "string" ? b.arguments.path : undefined;
		if (!path) continue;
		if (b.name === "read") fileOps.read.add(path);
		else if (b.name === "write") fileOps.written.add(path);
		else if (b.name === "edit") fileOps.edited.add(path);
	}
}

/** 去重排序：modified = write∪edit，readFiles = read 中未被改的（对齐内核 computeFileLists）。 */
export function computeFileLists(fileOps: FileOps): { readFiles: string[]; modifiedFiles: string[] } {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	return {
		readFiles: [...fileOps.read].filter((f) => !modified.has(f)).sort(),
		modifiedFiles: [...modified].sort(),
	};
}

/**
 * 文件清单机械附录（改进族 3b）：卡尾两行清单，零 LLM、确定性。
 * 空（两清单皆无）→ 空串，不附空段。
 */
export function formatFileAppendix(fileOps: FileOps): string {
	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	const lines: string[] = [];
	if (readFiles.length > 0) lines.push(`【文件清单】读：${readFiles.join("、")}`);
	if (modifiedFiles.length > 0) lines.push(`${lines.length ? "" : "【文件清单】"}改：${modifiedFiles.join("、")}`);
	return lines.join("\n");
}

/** 组装 unified 卡：标记头 + 骨架四段（LLM 填槽，clamp 后）+ tab 明细段（零 LLM 渲染器）。 */
export function buildUnifiedCard(skeletonText: string, boardText: string): string {
	const top = clampSkeleton(skeletonText);
	return [UNIFIED_MARKER, top, boardText].filter((s) => s.trim()).join("\n");
}

/* ------------------------------------------------------------------ */
/* 活看板（原地刷新）                                                  */
/* ------------------------------------------------------------------ */

/** 活看板 tick 周期 env（毫秒）。 */
export const BOARD_TICK_ENV_VAR = "PI_PPS_BOARD_TICK_MS";
export const BOARD_TICK_DEFAULT_MS = 30_000;
/** 空闲定时判变注入阈（分钟，2026-11-11 拍板：敲门退役改判变定时注入）。 */
export const IDLE_PUSH_ENV_VAR = "PI_PPS_IDLE_PUSH_MIN";
export const IDLE_PUSH_DEFAULT_MIN = 10;

export function resolveIdlePushMin(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[IDLE_PUSH_ENV_VAR]);
	return Number.isFinite(n) && n > 0 ? n : IDLE_PUSH_DEFAULT_MIN;
}

/** 催办兜底阈（分钟，2026-11-11 拍板：watchdog 降级为催办，异常注入后超阈无处置才催）。 */
export const URGE_ENV_VAR = "PI_PPS_WD_URGE_MIN";
export const URGE_DEFAULT_MIN = 30;

export function resolveUrgeMin(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[URGE_ENV_VAR]);
	return Number.isFinite(n) && n > 0 ? n : URGE_DEFAULT_MIN;
}

/**
 * 已呈现异常指纹注册表（进程内共享，board/watchdog 同进程单源）：board 事件
 * 注入收录 E2 异常时登记 `anom:<kind>:<tab>` → 注入时刻；watchdog 催办据此判
 * 「已注入但超阈无处置」。不落盘（催办终身一次的落盘去重在 watchdog state）。
 */
export const presentedAnomaly = new Map<string, string>();

/** 唤醒级投递预算（2026-11-11 路径 A 拍板）：系统发起回合的节流闸——每小时上限
 *  （env PI_PPS_WAKE_MAX_PER_HOUR，默认 12）。超限 = 降级懒注入卡片（信息照常进
 *  上下文、事件照常标已呈现，不丢），预算窗滚动恢复后下次事件自动补开回合——
 *  系统回合永不与 origin 回合预算互锁（预算只拦长动作工具，唤醒回合开新预算，
 *  无死锁面；本闸防的是唤醒风暴）。进程内节流（不落盘，重启即满额可接受）。 */
export const WAKE_MAX_PER_HOUR_ENV_VAR = "PI_PPS_WAKE_MAX_PER_HOUR";
export const WAKE_MAX_PER_HOUR_DEFAULT = 12;
const wakeStamps: number[] = [];

export function allowWakeTurn(now = Date.now(), env: Record<string, string | undefined> = process.env): boolean {
	const raw = Number(env[WAKE_MAX_PER_HOUR_ENV_VAR]);
	const cap = Number.isFinite(raw) && raw > 0 ? raw : WAKE_MAX_PER_HOUR_DEFAULT;
	while (wakeStamps.length && now - wakeStamps[0] >= 3600 * 1000) wakeStamps.shift();
	if (wakeStamps.length >= cap) return false;
	wakeStamps.push(now);
	return true;
}

/** 测试隔离：清空唤醒预算窗。 */
export function resetWakeBudget(): void {
	wakeStamps.length = 0;
}


export function resolveBoardTickMs(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[BOARD_TICK_ENV_VAR]);
	return Number.isFinite(n) && n >= 250 ? n : BOARD_TICK_DEFAULT_MS;
}

/**
 * 活看板刷新判定：与在架卡片内容不同才需要动（仅状态变化才改写）。
 */
export function refreshNeeded(liveCardText: string | undefined, freshText: string): boolean {
	return liveCardText !== freshText;
}

/* ------------------------------------------------------------------ */
/* 唤醒席位门禁（补录三十·追加单，2026-11-17 拍板 B）                    */
/* ------------------------------------------------------------------ */

/**
 * 唤醒席位门禁（纯函数；idle tick 与 input 搭便车两条注入线同用一判）。
 * 背景：§5.0 P0「被派遣 tab 不做 idle 推送」一刀切，派遣来源翻转 PM 后有自家
 * 交付债/⚑ 仍被禁言且门禁零留痕（BACKLOG「派遣 tab 升格 origin 后 idle 唤醒权
 * 未升格」实证：静默 112 分钟、名下 5 笔堆积）。拍板：按 registry 钉座判唤醒权——
 *   ① 无派遣标记 → origin 席恒放行；钉座 seat=pm → 放行（PM 席须能自我唤醒看板）；
 *   ② 钉座 seat=worker：仅当名下有自家派遣的活工人，或自家名下待处置投递/⚑
 *      （已升格为派遣者）才放行；否则禁言（自我唤醒回路防线实质保留）；
 *   ③ 无 seat 字段老记录 → 保守回退现行为（不推送）；老会话在下一次被供给
 *      写钉座后自然获得新语义（写点 pinSeat 只 set-if-absent，不改历史）。
 *   ④ 否决必须留痕（调用方以返回 reason 落 wake-gate 事件，source 标明注入线）。
 * 注入内容防线不在此函数：推送内容仍只含看板、不携带正文（pushBoard 既有纪律）。
 */
export interface IdleSeatGateInput {
	/** 派遣形态在身（身份单账本：selfTabRecord 命中行；false = origin 席，恒放行）。 */
	dispatched: boolean;
	/** registry 钉座（readPinnedSeat）；undefined = 老记录/读不到 → 保守禁言。 */
	pinned: "pm" | "worker" | undefined;
	/** 自家名下活工人数：registry originSessionId=本会话 ∧ 窗口存活 ∧ 未释放。 */
	ownLiveWorkers: number;
	/** 自家名下待处置投递/⚑ 数：投影 unacked（含提问）落在自家派遣的 tab 上。 */
	ownPending: number;
}

export function idleSeatGate(i: IdleSeatGateInput): { allow: boolean; reason: string } {
	if (!i.dispatched) return { allow: true, reason: "origin" };
	if (i.pinned === "pm") return { allow: true, reason: "pinned-pm" };
	if (i.pinned === "worker") {
		if (i.ownLiveWorkers > 0) return { allow: true, reason: "worker-dispatcher-live" };
		if (i.ownPending > 0) return { allow: true, reason: "worker-dispatcher-pending" };
		return { allow: false, reason: "worker-pinned" };
	}
	return { allow: false, reason: "legacy-no-seat" };
}

/* ------------------------------------------------------------------ */
/* 会话异常态暂停注入（席位修复单②，2026-11-18 拍板）                    */
/* ------------------------------------------------------------------ */

/**
 * 异常态注入门禁（纯函数；idle tick 与 watchdog 唤醒同判）：上一回合 LLM 调用
 * 失败（供应商 429/额度耗尽，实证形态 = assistant stopReason:"error" +
 * errorMessage，快照 apiFailStreak/lastError 已追踪）时，idle 唤醒门禁短路
 * 不注入——否则每 10 分钟唤醒一次，错误滚屏灌大上下文（2026-11-18 实证缺陷）。
 *   ① 无错误在身（apiFailStreak=0 或无 lastError）→ 放行；
 *   ② 有错误且「真人输入时点 ≥ 错误时点」→ 放行（恢复条件=收到用户真实输入：
 *      错误后用户发话，新回合本就该跑，看板搭便车照常）；
 *   ③ 有错误且错误后再无真人输入 → 暂停（错误只经 wake-gate 事件留痕，
 *      同 reason 节流不刷屏）；watchdog 唤醒同判。
 * 判定只看快照机械字段，不猜；恢复态由调用方（board 进程内真人输入时点）供给。
 */
export interface ErrorPauseGateInput {
	/** 快照 apiFailStreak（assistant stopReason=error 连击；0 = 无错误在身）。 */
	apiFailStreak: number;
	/** 快照 lastError.at（episode 起始时点；无错误 = undefined）。 */
	lastErrorAt?: string;
	/** 本会话最近一次真人输入时点（interactive input；undefined = 未收到过）。 */
	lastUserInputAt?: string;
}

export function errorPauseGate(i: ErrorPauseGateInput): { paused: boolean; reason: string } {
	if (!i.apiFailStreak || !i.lastErrorAt) return { paused: false, reason: "no-error" };
	if (i.lastUserInputAt && i.lastUserInputAt >= i.lastErrorAt) {
		return { paused: false, reason: "recovered-after-user-input" };
	}
	return { paused: true, reason: "llm-error-streak" };
}

/* ------------------------------------------------------------------ */
/* 违规降级门（补录五十二，2026-11-18）                                 */
/* ------------------------------------------------------------------ */

/**
 * 违规降级门（纯函数；与 errorPauseGate 同架构三件套：board idle 短路 +
 * watchdog 唤醒同判 + 拒绝必留痕）。
 *
 * 背景（2026-11-18 上午实证）：PM 席连续 16 次长动作硬扛只读查证，吃满软提醒仍
 * 不收敛。软提醒是**回合内**信号、零代价；层 A（启动注入，violation-state.ts）
 * 治「回合间失忆」，本门治「知道但不动」——把升级档之后的 idle 唤醒**降级**：
 * 仍放行唤醒（变化不该被吞），但少给一句「请处置或继续」的继续硬扛许可，改写为
 * 「本回合限派单/只读」，长动作明确指向后台/派单。
 *
 * 边界（克制，2026-11-18 PM 拍板）：
 *  ① 门只看**上一回合**的持久化违规计数（跨回合存活，见 violation-state.ts），
 *     priorViolations ≥ threshold+2（= 升级档文案已触发过的量）才落门；
 *  ② **用户真实输入起的回合永不拦**——用户在场即用户主导，硬拦会误伤正常对话；
 *     故本门只在 idle 唤醒线生效，且不否决唤醒本身（不 short-circuit 推送）；
 *  ③ 回春：一次「用户真实输入 + 本回合零违规」即清零，门自动抬起（不搞终身惩罚）。
 */
export interface ViolationGateInput {
	/** 上一回合（跨回合持久化）的最终违规计数；0 = 干净。 */
	priorViolations: number;
	/** 该计数对应的软阈值（升级档 = threshold+2）。 */
	threshold: number;
}

export function violationGate(i: ViolationGateInput): { allow: boolean; reason: string } {
	// 取整+夹零：状态文件是观察面，坏数据按「无违规」处理（治理面不得反噬主路径）。
	const n = Number.isFinite(i.priorViolations) ? Math.max(0, Math.floor(i.priorViolations)) : 0;
	const t = Number.isFinite(i.threshold) ? Math.floor(i.threshold) : 0;
	if (t <= 0) return { allow: true, reason: "no-threshold" };
	if (t + 2 > n) return { allow: true, reason: "below-escalation" };
	return { allow: false, reason: "violation-escalation" };
}

/* ------------------------------------------------------------------ */
/* 看板唤醒投递形态门禁（补录五十一，2026-11-18）                        */
/* ------------------------------------------------------------------ */

/**
 * 唤醒投递形态（纯函数；pushBoard 发送前的最后一次机械判定）。
 *
 * 背景（2026-11-18 实证「收官静默期空唤醒」，补录五十一）：idle 唤醒原以
 * `sendUserMessage(正文, {deliverAs:"followUp"})` 发送。pi 内核
 * （`agent-session.js#sendUserMessage` → `prompt()`）对 sendUserMessage 只有一种
 * 语义——**总是起回合**（注释原文 "Always triggers a turn"）；`deliverAs` 仅在
 * 流式中决定排队方式，空闲时它就是一个普通用户消息。于是空闲唤醒落盘形态为
 * `message:user`（不是 `custom_message`），且这条 user 消息本身会触发 `input`
 * 事件 → 本扩展的搭便车线给它配一张 `tab-counts source=input` 卡。
 * 副作用链：①这条 user 消息进上下文即用掉唤醒预算 ②LLM 回合结束后基线已推进，
 * 用户「回复」这次唤醒时是**纯人话、零变化** —— 新回合无变化可带、下次 tick 也
 * 判 no-change，于是「问了没人回」的空唤醒每小时一次空转（且真实变化被埋进对话
 * 噪音）。
 *
 * 形态三选一：
 *  ① `"turn"`（起回合）：看板行**相对上次静默投递有变化**——只有「有事发生」才
 *     配得上一次 LLM 回合（判变门禁的语义补全：此前 idle 线只判「投影指纹变了」，
 *     没判「看板行本身是否变了」，两者在 user 回复/销读等过程事件上会分叉）；
 *  ② `"tail"`（搭便车尾巴，`sendMessage{triggerTurn:false}`）：无变化且本回合尚未
 *     免检投递过——把看板挂进当前回合的回复尾部（零新回合、零唤醒预算）；
 *     同一回合只投一次（`tailSentThisTurn`），否则每 tick 都往上下文塞一份。
 *     呈现面去重（2026-11-22 拍板）：**两条投递线共用呈现面基线 `lastPushed`**——
 *     看板行相对上次投递没变 → 后来者 silent（呈现冗余不重投，ctx 慢性膨胀收敛）；
 *     变了 → 照发（变化不丢）。首见（lastPushed undefined）必投。
 *  ③ `"silent"`：无变化且本回合已投过——**什么都不发**（收官静默期的正确形态：
 *     用户没说话、世界没变化，就没有任何该注入的理由）。
 * 空白看板（用户自己已销账）在 idle 线永不起回合：无信息可读，起了也是噪音。
 */
export interface WakeDeliveryDecisionInput {
	/** 当前看板行（countsRoster 实测产出，已去空白）。 */
	boardText: string;
	/** 本进程上次静默投递的看板行（undefined = 本会话尚未投递过）。 */
	lastPushed?: string;
	/** 本回合内是否已投过免检尾巴。 */
	tailSentThisTurn: boolean;
}

export function wakeDeliveryForm(i: WakeDeliveryDecisionInput): "turn" | "tail" | "silent" {
	const blank = i.boardText.trim().length === 0;
	const changed = i.lastPushed === undefined || i.boardText !== i.lastPushed;
	if (!blank && changed) return "turn";
	if (i.tailSentThisTurn) return "silent";
	// 呈现面去重（2026-11-22 拍板）：看板行相对上次投递没变 → 后来者 silent。
	// lastPushedBoardText 由 input 搭便车线与 idle 线共用（board.ts），任一线发出
	// 后基线即推进，另一线再遇同文本不再重投。
	if (i.lastPushed !== undefined && i.boardText === i.lastPushed) return "silent";
	return "tail";
}

/* ------------------------------------------------------------------ */
/* 监督席门禁（origin 席位件：回合预算 / watchdog，2026-11-17 家族收口单） */
/* ------------------------------------------------------------------ */

/**
 * 监督席门禁（纯函数）：判定本进程是否该启用「origin 侧自我监督组件」
 * （回合预算软提醒、watchdog 常驻扫描）。
 *
 * 背景（「派遣标记一刀切」家族，2026-11-17 用户拍板收口）：这些组件原用
 * `!dispatched`（env 标记时代的一刀切）——派遣 tab 升格为 PM/origin 席后仍被当作
 * 工人禁用，实证后果：①PM 席零预算提醒 ②PM 席名下 ⚑ 滞留 1.5h 无人催办
 * （watchdog 缺位）。拍板口径 = 按**席位**判，与 idleSeatGate 同一套钉座语义：
 *   ① 无派遣标记 → origin 席：启用；
 *   ② 钉座 seat=pm → 启用（PM 收任务书仍是 pm，钉座恒定性见 seatOf）；
 *   ③ 钉座 seat=worker → 不启用（工人受 toolPolicy 约束，预算管的是指挥席；
 *      tab 侧自身异常走 errorWatcher 原路）；
 *   ④ 无 seat 字段老记录/读不到 → 保守回退现行为（不启用），下次被供给写钉座
 *      后自然获得新语义（写点只 set-if-absent，不改历史）。
 * 注意 watchdog 的 `dispatched` 维度（派遣 vs origin）与席位维度是两回事，
 * 本函数只回答「要不要起监督件」，不动 dispatched 的任何含义。
 */
export interface SupervisionSeatGateInput {
	/** 派遣形态在身（身份单账本：selfTabRecord 命中行；false = origin 席，恒启用）。 */
	dispatched: boolean;
	/** registry 钉座（readPinnedSeat）；undefined = 老记录/读不到 → 保守不启用。 */
	pinned: "pm" | "worker" | undefined;
}

export function supervisionSeatGate(i: SupervisionSeatGateInput): { enabled: boolean; reason: string } {
	if (!i.dispatched) return { enabled: true, reason: "origin" };
	if (i.pinned === "pm") return { enabled: true, reason: "pinned-pm" };
	if (i.pinned === "worker") return { enabled: false, reason: "worker-pinned" };
	return { enabled: false, reason: "legacy-no-seat" };
}
