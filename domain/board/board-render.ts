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

import type { TabDispositions, DeliveryRecord } from "../dispositions.ts";
import { taskbookReminderLine } from "../taskbook.ts";
import { fmtDuration } from "../../core/ui-util.ts";
import { createHash } from "node:crypto";
import { debugLog } from "../../core/debug.ts";
import type { OwnershipSummary } from "../reconcile-core.ts";
import { ownershipVerdict, type FreshContext, type WindowIdBySessionId } from "../reconcile-core.ts";
import { selfOwnedWindowCount, type WindowOwnershipModel } from "../window-ownership.ts";
import { isForeignPmRoleRow, isForeignPmRoleRowByLabels } from "../scope.ts";
/** 本会话行型（沿革：SelfBudgetTag 曾含 bashBudgetTag 预算标记，随 budget-tag-retire 单 2026-11-27 退役——快照记账字段保留，退役的只是呈现面）。 */
export interface SelfBudgetTag {
	turns?: number;
	age?: string;
	ctx?: string;
}
/** 本会话单行化判定集（装配出口传入）：命中行即本会话行，身份换 selfIdentityTag。 */
export interface SelfRowMerge {
	selfIds: ReadonlySet<string>;
	selfIdentityTag?: IdentityTag;
	selfBudget?: SelfBudgetTag;
}
import type { BoardFiveState } from "../projection.ts";

/** §15 定稿：每行欠账两计数——进 N（tab→origin 未处置投递）/ 出 N（origin→tab 未消费下行）。 */
/** 待处置投递的最小形状（投影 unacked 与旧台账记录同构取这几个字段）。 */
export interface PendingDeliveryLike {
	id: string;
	kind: string;
	settledAt?: string;
	summary?: string;
	/** 归属会话（可定位 = 能拉取正文/销读）。缺/null = 幽灵账。 */
	sessionId?: string | null;
	/** 件三（board-ledger-unify）：真人键盘驱动的回合收尾投递——合流后由
	 *  countPendingDeliveries 单点排除计数（wake-gate-source-unify 单③）。 */
	manual?: boolean;
}

/**
 * 统一待处置可见性谓词 + 计数（wake-gate-source-unify 单③合流点收敛，2026-11-29；
 * 计数一路化单·件五 2026-11-29：取数面 = 台账唯一计数源，投影退役出计数（unionPendingDeliveries
 * 已删除——原「投影优先合流」过渡形态不再存在；去重由台账 deliveries 对象键结构保证）。
 * 本层仍为**唯一**过滤计数点（manual/terminal/voided），计数与判变键同源；可定位性由
 * splitLocatablePending 分流（unlocatable 不计数不唤醒，同单 6 口径）。
 */
export function countPendingDeliveries(
	records: readonly (PendingDeliveryLike & { manual?: boolean; voided?: unknown; disposition?: string })[],
): { inCount: number; inQuestions: number } {
	let inCount = 0;
	let inQuestions = 0;
	for (const d of records) {
		if (d.voided) continue; // 死信：防御性剔除（主剔除在投影/台账层）
		if (d.manual === true) continue; // 件三：manual 唯一计数面判定点
		if (d.disposition !== undefined && d.disposition !== "待处置") continue; // 台账终态不计数
		if (d.kind === "结论") inCount++;
		else if (d.kind === "提问") inQuestions++;
	}
	return { inCount, inQuestions };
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
	/** T-number recovered from tab-id assign events (exited rows keep it). */
	tabId?: string;
	/** 派遣血缘（回归修复单，2026-11-22；见 docs/DESIGN-final 对应拍板）：投影 spawn 事件 originSessionId 回填，
	 *  board-scope 血缘判据（行 originSessionId === 本会话会话 id）的取数面。 */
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
	/** 派遣上下文回带单（2026-11-25）：最近一封 deliver 的 inReplyTo / 时刻（事件层回填）。 */
	lastDeliverInReplyTo?: string;
	lastDeliverAt?: string;
	/** ⑤十列·任务列取数：活跃 downlink 正文首行【】摘要（认领窗/无活跃任务书为空，纯机械投影）。 */
	activeTaskSummary?: string;
	/** ⑤十列·最后回复列取数：最近 deliver 正文首行摘要 ≤30 字。 */
	lastDeliverSummary?: string;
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
	 *  行保留（审计/tab_ledger 复盘），只是不计入「在跑」。 */
	deadAt?: string;
	deadReason?: string;
	/** 快照无主标注（补录十九）：渲染时归属判定无持有者的快照行。仅内存视图，
	 *  不入盘台账；不计「在跑」，行保留可排查。窗口回归自动恢复 running。 */
	orphanAt?: string;
	orphanReason?: string;
	/** 存活反投影·标签同源化（2026-11-29 拍板）：label 已被 tmux window_name 真值
	 *  替换时保留 registry 原 label（对账键/寻址仍按 registry 名，呈现用窗名）。 */
	registryLabel?: string;

	/** Self-window physical key backfill (board-assembly-regression ②, TMUX_PANE
	 *  self-evidenced). In-memory presentational field only, never persisted.
	 *  Layer-1 door type (gate 2 scan 2). */
	windowId?: RegistryRowPhysicalKey;

	/** 在跑统计（快照合并所得，不入盘真源语义——渲染增强字段）。 */
	live?: LiveStat;
	/** §6 处置统计（补录十七：delivery-ledger 合并所得，渲染增强字段）。 */
	deliveries?: TabDispositions;
	/** 未处置投递（单 2 可发现性）：逐条带 id + 机械摘要，供 --detail 与
	 *  tab_close 提醒直接给出可执行的 tab_ack 清单（零 LLM）。 */
	pendingDeliveries?: { id: string; kind: string; settledAt?: string; summary?: string }[];
	/** U3 §3.6: obligation age overdue (2h stale threshold) — renders the ⏰ marker. */
	obligationOverdue?: boolean;
	/** Deliverable 3 (2026-12-11): oldest pending obligation age (ms) — renders
	 *  the `最老` marker next to the kinds column. */
	obligationAgeMs?: number;
	/** 孤儿投递行（单 2）：board 无此 label 记录、仅由投递/事件投影合成。 */
	orphanDeliveryRow?: boolean;
	/** P3b 承诺清单：任务一句话（事件层 goal 投影；提取失败留空，展示回退 tab 名）。 */
	goal?: string;
	/** P3b 承诺清单：首个生命周期事件时间（spawn/adopt/reopen at）。 */
	startedAt?: string;
	/** P3b waiting party (retired with the old queue system; rendering no longer consumes). */
	waitingParty?: WaitingParty;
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
	/** 任务段口径（2026-12-01 拍板）：段起点（idle→running 跃迁点）与段内轮数。
	 *  快照层单一来源（snapshot.ts）；旧快照无此字段时 liveCols 逐项缺省。 */
	segmentStartAt?: string;
	segmentTurns?: number;
	/** 段末冻结点（idle/settling 快照自报；渲染侧 idle 冻结取值）。 */
	segmentEndAt?: string;
	/** 最近工具环（快照 lastTools 透传；四层降级②历史工具取数源）。 */
	lastTools?: { tool: string; summary: string; at: string; ok: boolean }[];
	/** tool-loop 采集环（退化模式矩阵单：最新输出列重复计数数据源）。 */
	loopRing?: { tool: string; normalized: string; outputHash: string; stateSig?: string }[];
	/** B 类标记采集（退化模式矩阵单）：回合内文件写入计数/验证证据/完成声明。 */
	bMarkers?: { fileTouchCounts: Record<string, number>; sawVerification: boolean; doneClaimed: boolean };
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
 * 快照新鲜度已退役（2026-11-24 看板严格一致·机械对账拍板）：快照行存在与否只由
 * tmux 窗口持有决定（活着就有行，没窗不成行——annotateSnapshotRunning 判定），
 * 不再按 lastEventAt 距今过滤；freshCutoffMs 形参保留（旧调用点兼容，忽略）。
 */
export function mergeSnapshots(
	records: TabRecord[],
	snapshots: { label: string; sessionId?: string; project: string; phase: string; lastEventAt?: string; turns?: number; startedAt?: string; segmentStartAt?: string; segmentTurns?: number; segmentEndAt?: string; ctxPercent?: number | null; lastAction?: string; model?: string; errStreak?: number; lastError?: { message: string; at: string }; dispatched?: boolean; lastTools?: { tool: string; summary: string; at: string; ok: boolean }[]; currentTool?: { tool: string; summary: string; startedAt: string }; loopRing?: { tool: string; normalized: string; outputHash: string; stateSig?: string }[]; bMarkers?: { fileTouchCounts: Record<string, number>; sawVerification: boolean; doneClaimed: boolean } }[],
	opts?: { now?: number; freshCutoffMs?: number },
): TabRecord[] {
	const out = records.map((r) => ({ ...r }));
	const byLabel = new Map(out.map((r) => [r.label, r]));
	for (const s of snapshots) {
		const stat: LiveStat = {
			...(s.phase ? { phase: s.phase } : {}),
			...(typeof s.turns === "number" ? { turns: s.turns } : {}),
			...(s.startedAt ? { startedAt: s.startedAt } : {}),
			// 任务段口径（2026-12-01 拍板）：段字段透传（快照层单一来源）。
			...(s.segmentStartAt ? { segmentStartAt: s.segmentStartAt } : {}),
			...(typeof s.segmentTurns === "number" ? { segmentTurns: s.segmentTurns } : {}),
			...(s.segmentEndAt ? { segmentEndAt: s.segmentEndAt } : {}),
			// 追加②：lastTools 透传（四层降级②历史工具取数源；渲染端不做重算）。
			...(s.lastTools?.length ? { lastTools: s.lastTools } : {}),
			...(s.ctxPercent !== undefined ? { ctxPercent: s.ctxPercent } : {}),
			...(s.lastAction ? { lastAction: s.lastAction } : {}),
			...(s.model ? { model: s.model } : {}),
			...(s.errStreak ? { errStreak: s.errStreak } : {}),
			...(s.lastError ? { lastError: s.lastError } : {}),
			...(s.currentTool ? { currentTool: s.currentTool } : {}),
			...(s.loopRing?.length ? { loopRing: s.loopRing } : {}),
			...(s.bMarkers ? { bMarkers: s.bMarkers } : {}),
		};
		const rec = byLabel.get(s.label);
		// 同名新旧行让位（2026-11-23 看板一致性三修④）：台账终态行（旧行退场）按
		// label 压住同名新行的在跑快照，新管家在板上被渲染成「已退」（真机实证：
		// llm 项目旧行关闭后重开同名新行，活窗 0）。机械判据：台账行已终态 ∧ 快照
		// 带 sessionId ∧ 两者身份不同（或台账行无 sessionId 无法证同）→ 旧终态行
		// 让位，快照新行行照常入列；旧行退场事实仍在事件日志/投影（tab_history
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
	// 同名新旧行让位配套（2026-11-23 三修④）：mergeSnapshots 已把旧终态行剔掉，
	// 这里再守一道——写入前若同 label 已有终态旧行且新行身份不同（ sessionId
	// 不同或旧行无 id），旧行让位（删除）再写入，防止会话轮换后旧退场状态
	// 经台账回放重新盖住新行。同 id（同会话重放）合并语义不变。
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
	if (r.status === "running") return false;
	return isPlaceholderDebt(r.openItems) && (r.pendingQuestions ?? 0) === 0;
}

/** 时长 age 的人读格式：分/小时（一位小数）/天。 */

/**
 * 机械相位三元组（BOARD-EVENTS-UNIFY §5 §15 定稿）：回合内 / 空闲 / 已退。
 * 只报机械事实，不做"任务是否结束"的运行时语义判断。
 */
export type MechPhase = "回合内" | "空闲" | "已退";

const TERMINAL_STATUS: ReadonlySet<TabStatus> = new Set(["exited", "closed", "dead-inferred", "orphan-snapshot"]);
// orphan-snapshot 状态退役（机械对账拍板 C，2026-11-24）：不再产生新行；历史残留行
// 按终态口径呈现（已退/不活跃），不再有「空闲（快照）」第三态。

export function mechPhaseOf(r: TabRecord): MechPhase {
	if (TERMINAL_STATUS.has(r.status)) return "已退";
	// 已回执： settle 后停在提示符（默认空闲）；快照显示仍活跃才按回合内
	if (r.status === "reported") return r.live?.phase && r.live.phase !== "idle" ? "回合内" : "空闲";
	return r.live?.phase === "idle" ? "空闲" : "回合内";
}

/**
 * B 类标记（退化模式矩阵单，2026-12-02）：看板信息层（L1，永不告警）。
 * 判据所需事实全部来自快照自报采集（bMarkers）+ live 段数据；不可得保守不标。
 *  - B1 原地打转：同文件反复改 ≥3 ∧ 无验证证据变化（回合内未见过验证命令）
 *    ∧ 无新 commit（stateSig 用 git 取证——全等 ⇒ 无新 commit）∧ 段内窗 ≥20min；
 *  - B2 过早收口：回合内声称完成 ∧ 无验证证据（快照采集）——commit 维度由
 *    stateSig 判（stateSig 不可得则不标）；
 *  - B3 长时间零产出：段龄 ≥30min ∧ 段内无文件改动 ∧ 无新 commit（stateSig）。
 * 呈现形态：状态列缀「· 疑似原地打转」/「· 完成声明无证据」/「· 零产出」。
 */
export function bMarkerTags(
	live: LiveStat | undefined,
	nowMs: number,
): string {
	if (!live?.bMarkers) return "";
	const m = live.bMarkers;
	const segStart = Date.parse(live.segmentStartAt ?? "");
	const windowMin = Number.isFinite(segStart) ? (nowMs - segStart) / 60000 : 0;
	const maxTouches = Math.max(0, ...Object.values(m.fileTouchCounts ?? {}));
	const tags: string[] = [];
	// B1（窗 ≥20min ∧ 同文件改 ≥3 ∧ 无验证证据 ∧ 段内推进中）——commit 维度
	// 不可得（bMarkers 不含），以「回合内零验证证据 ∧ 无验证」近似，保守方向：宁漏报。
	if (windowMin >= 20 && maxTouches >= 3 && !m.sawVerification && live.phase !== "idle") tags.push("疑似原地打转");
	// B2（声称完成 ∧ 无验证证据）
	if (m.doneClaimed && !m.sawVerification) tags.push("完成声明无证据");
	// B3（段龄 ≥30min ∧ 段内零文件改动）——commit 维度同样保守不判
	if (windowMin >= 30 && maxTouches === 0 && Object.keys(m.fileTouchCounts ?? {}).length === 0 && live.phase !== "idle") tags.push("零产出");
	return tags.length ? ` · ${tags.join(" · ")}` : "";
}

/**
 * 五态判定（已退役为查询过滤条件，BOARD-EVENTS-UNIFY §5 §15 定稿；仅
 * --status 筛选与旧视图兼容继续可用，不再是行级状态或页脚总计）。
 *
 * 补录四十一·追加（2026-11-18）：`errStreak → 异常` 一路可过**窗口持有前提**
 * （可选第二参，传入才生效；缺省保持旧行为，旧调用点零回归）。
 * 「orphan-snapshot → 异常」特判已随 orphan-snapshot 状态退役（2026-11-24 机械
 * 对账拍板 C）删除——本条判的是「快照自报的 errStreak」，陈旧快照会外溢到有主
 * 的活窗行，故需要窗口前提。
 */
export function fiveStateOf(r: TabRecord, windowCtx?: AnomalyWindowContext): BoardFiveState {
	if (r.status === "running") return "在跑";
	if ((r.pendingQuestions ?? 0) > 0) return "待答";
	if (errStreakHighWaterMark(r, windowCtx)) return "异常";
	const d = r.deliveries;
	if ((d && (d.debt > 0 || d.followUp > 0 || d.stalePending > 0)) || !isPlaceholderDebt(r.openItems)) return "挂账";
	return "已结束";
}

/** 行是否计「活窗」（回合内/空闲；已退不计——§11-5 一致性口径）。 */
export function isLiveRow(r: TabRecord): boolean {
	return mechPhaseOf(r) !== "已退";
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
 *  - 展示名（本文件的 countsCol/countsLine 文案）= 待处置/未读/⚑/⚠异常；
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

/**
 * Deliverable 3 (2026-12-11 user decision): the pending column shows KINDS,
 * not only a count — `待处置 2（⚑提问 · 结论）`. The oldest-obligation age and
 * the overdue marker are preserved (⏰ + `最老 3h`; age flows from the
 * obligation query via the row's obligationAgeMs/obligationOverdue).
 * Kinds come from r.pendingDeliveries (one entry per pending turn, U3).
 */
export function kindsPendingCol(r: TabRecord, c: TabCounts): string {
	const overdue = r.obligationOverdue ? "⏰" : "";
	const oldest = r.obligationAgeMs !== undefined && r.obligationAgeMs > 0 ? ` 最老 ${fmtOblAge(r.obligationAgeMs)}` : "";
	const base = `${overdue}待处置 ${c.inCount}${oldest}`;
	const ds = r.pendingDeliveries ?? [];
	if (ds.length === 0) return base;
	const questions = ds.filter((d) => d.kind === "提问").length;
	const kinds: string[] = [];
	if (questions > 0) kinds.push(`⚑提问${questions > 1 ? ` x${questions}` : ""}`);
	for (const k of ["结论", "中间叙述", "无回复"]) {
		const n = ds.filter((d) => d.kind === k).length;
		if (n > 0) kinds.push(k === "结论" && n > 1 ? `结论 x${n}` : k);
	}
	if (kinds.length === 0) return base;
	return `${base}（${kinds.join(" · ")}）`;
}

export function countsCol(r: TabRecord, opts?: { full?: boolean }): string {
	const c = countsOf(r);
	const parts: string[] = [];
	// Pending markers: ⚑ = question kind; pending = a returned delivery (no full text).
	if (c.inCount > 0) parts.push(kindsPendingCol(r, c));
	if (c.inQuestions > 0 && c.inCount === 0) parts.push(`⚑ ${c.inQuestions}`);
	if (opts?.full && c.outCount > 0) parts.push(`出 ${c.outCount}`);
	return parts.length ? parts.join(" · ") : "—";
}

/**
 * 十列·待处置列取数（派遣上下文回带单⑤）：计数+⚑（从旧备注列拆出，口径同 countsCol）。
 */
export function pendingCol(r: TabRecord): string {
	const c = countsOf(r);
	const parts: string[] = [];
	if (c.inCount > 0) parts.push(kindsPendingCol(r, c));
	if (c.inQuestions > 0 && c.inCount === 0) parts.push(`⚑ ${c.inQuestions}`);
	return parts.length ? parts.join(" · ") : "0";
}

/** 表头图例（~40 tokens，零 LLM）：让记号自解释，不必回查文档。 */
export const BOARD_LEGEND =
	"图例：待处置=契约在身的交回 · ⚑=等我回答 · 异常=需查证 · 挂账=已退/无窗行，义务未清 · 正文 tab_history 按需拉取";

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
	if (mechPhaseOf(r) === "已退") return false;
	if (!windowLabels) return true; // 无归属信息/tmux 不可用：保守（行为同旧版）
	// running 行必须窗口持有才进活窗区；reported 等非终态行仍持窗（消亡者已被标 dead-inferred）
	// identity-key-closure 单：查表键 = 行 sessionId（判定键）；无 sid 考古行回落 label。
	//（aa10a44）后活窗行 label = tmux 窗名真值，翻译后名不在 windowIdByLabel 键集（归属判定，非呈现）
	//（registry 简式 label）→ 恒 miss → 全部 running 行掉历史区（活窗 0，命令线实证）。
	if (r.status === "running") return windowLabels.has((r as { sessionId?: string }).sessionId ?? r.label);
	return true;
}

/**
 * 异常标记所需的最小「窗口持有」判定上下文（补录四十一）。
 * 刻意**不依赖** OwnershipSummary.available——tmux 不可用时 available=false，
 * 但行区仍然保守全计活窗区（`windowHeldLabels` 返回 undefined），此时异常标记
 * 必须同步保守（保持旧行为），否则 tmux 一挂整块 ⚠ 也会消失。两套口径同源。
 */
export interface AnomalyWindowContext {
	/** Retired payload (U1: judgment belongs to the pid primitive; shape kept to converge the import graph). */
	windowIdBySessionId: WindowIdBySessionId;
	aliveWindowIds: Set<string>;
	/** Retired payload. */
	fresh?: FreshContext;
	/** Judgment root (where snapshots and proc declarations live); the four-step check reads here. */
	stateRoot?: string;
	/** /proc root (tests inject a synthetic table; default = the real kernel table). */
	procRoot?: string;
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
 *    情形）才认 errStreak；已退（含历史残留的 orphan 行）/无窗 → 不标。
 *  - 未给窗口上下文（tmux 不可用 / 测试 / 无归属信息）：**保守回退旧行为**（全认）——
 *    tmux 一挂就整块静默比假告警更糟。
 * 口径实现复用 `ownershipVerdict`（与存活核对、reconcile GC、watchdog 同一函数，不漂移）。
 */
export function errStreakHighWaterMark(r: TabRecord, windowCtx?: AnomalyWindowContext): boolean {
	const streak = r.live?.errStreak ?? 0;
	if (streak <= 0) return false;
	if (!windowCtx) return true; // 无归属信息/tmux 不可用：保守（行为同旧版）
	if (mechPhaseOf(r) === "已退") return false; // 已退（含历史残留 orphan 行）：进程已不在，errStreak 是残留
	if (mechPhaseOf(r) === "已退") return false; // 已退/已关闭/已消亡：不对外告警
	// 窗口持有前提（unknown = 无从判定 → 保守认，与行区口径一致）；判定键 = 行 sessionId。
	return ownershipVerdict(r.sessionId, windowCtx.windowIdBySessionId, windowCtx.aliveWindowIds, windowCtx.fresh, { stateRoot: windowCtx.stateRoot, procRoot: windowCtx.procRoot }) === "alive";
}

/** Debt-zone obligation: pending work, a pending question, or a disposition debt. */
function hasRowObligation(r: TabRecord): boolean {
	const c = countsOf(r);
	return c.inCount > 0 || (r.pendingQuestions ?? 0) > 0 || hasDispositionDebt(r);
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

/** 全表进/出总计（wake-gate-source-unify 单① 2026-11-29：语义不变，①的头部取数面
 *  收敛在调用方 renderBoard/countsLine——传本域可见行，他会话管家行不进 totals）。 */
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
 *  - 已退/已回执行只在欠账时成行——openItems/pendingQuestions 不再单独成行
 *    （定稿欠账判据只有两条；⚑提问是进 N 的子计数，有提问必有进 N>0）。
 *  2026-11-24 机械对账拍板 C：orphan-snapshot 特判删除（该状态本身退役；若历史
 *  残留出现，按终态口径 = 只在欠账时成行）。 */
export function isLiveOrDebtRow(r: TabRecord): boolean {
	if (r.status === "running") return true;
	if (r.status === "dead-inferred") return false;
	const c = countsOf(r);
	if (c.inCount > 0) return true;
	return hasDispositionDebt(r);
}

/**
 * 页脚计数行（§15 定稿：watchdog 搭便车页脚）：`活窗 N · 进 M · 出 K`。
 * 取数域 = 默认视图行（活窗+欠账；isLiveOrDebtRow）——历史/兜底行不进页脚总计
 * （2026-11-11 口径修正：造数/兜底行曾把出 N 拖成全史累加）。周期推送废除——
 * 只在计数变化且 origin 被真实消息唤醒时随页脚呈现。
 */
export function countsLine(records: TabRecord[], opts?: { ownership?: OwnershipSummary; anomalyLabels?: Set<string>; anomalyWindows?: AnomalyWindowContext; homeProject?: string; foreignPmRegistryPath?: string; foreignPmSessionMap?: Map<string, string>; unattended?: boolean }): string {
	const zones = boardZones(records, opts?.ownership);
	// 头部取数面收敛（wake-gate-source-unify 单①，2026-11-29 用户拍板「不跟踪他项目 /
	// 他会话行只留可见性」）：他会话管家行的 inCount 不进头部 totals——与瘦身渲染口径
	// 同源（引用映射优先，回落 isForeignPmRoleRow 同一判据）；本域行计数不变。
	const view = [...zones.live, ...zones.debt].filter(
		(r) => !(opts?.homeProject !== undefined && (opts.foreignPmSessionMap
			? isForeignPmRoleRowByLabels(r, opts.foreignPmSessionMap, opts.homeProject)
			: isForeignPmRoleRow(r, { homeProject: opts.homeProject, ...(opts.foreignPmRegistryPath ? { registryPath: opts.foreignPmRegistryPath } : {}) }))),
	);
	const live = zones.live.length;
	const t = totalsCounts(view);
	void t;
	const anom = view.filter((r) => isAnomalousRow(r, opts)).length;
	// 2026-12-11 user decisions (post-u4 header trim + obligations follow-up
	// deliverable 4): the totals AND the anomaly segment are by-products, not the
	// judgement basis (DELIVERY-LOOP §3.6) — the per-obligation lines below are the
	// judgement basis; anomalies already show on the row status column (⚠异常).
	// Header = live window count + state suffixes only.
	// C 单（2026-11-30）：on 时追加「无人值守」标记；off 不显（省字符）。
	void anom;
	return `[tab 看板] 活窗 ${live}` + (opts?.unattended ? " · 无人值守" : "");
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

export function isAnomalousRow(r: TabRecord, opts?: { anomalyLabels?: Set<string>; anomalyWindows?: AnomalyWindowContext }): boolean {
	// 「orphan-snapshot → 异常」特判已随该状态退役（机械对账拍板 C）：无窗行
	// 由 annotateSnapshotRunning 判死，不再有 orphan 行；信号面与 errStreak 照旧。
	if (opts?.anomalyLabels?.has(r.label)) return true;
	return errStreakHighWaterMark(r, opts?.anomalyWindows);
}

/**
 * 单行在跑统计段逐项值（表格列取数）：缺省 — 由拼接处填。要点/最近工具列已退役（§15 定稿）。
 * 任务段口径（2026-12-01 拍板）：轮数 = 段内新增（segmentTurns）；时长 = 段龄
 * （running：nowMs - segmentStartAt；idle/reported/exited：segmentEndAt - segmentStartAt
 *  冻结段末值）。旧快照无段字段时回退旧口径（startedAt/turns），不硬造。
 */
function liveCols(live: LiveStat | undefined, nowMs: number): { turns: string; age: string; ctx: string; model: string } {
	if (!live) return { turns: "—", age: "—", ctx: "—", model: "—" };
	const segStart = Date.parse(live.segmentStartAt ?? "");
	const hasSeg = Number.isFinite(segStart);
	const running = live.phase !== "idle";
	let age: number | null = null;
	if (hasSeg) {
		const segEnd = Date.parse(live.segmentEndAt ?? "");
		age = running || !Number.isFinite(segEnd) ? nowMs - segStart : segEnd - segStart;
	} else {
		const started = Date.parse(live.startedAt ?? "");
		if (Number.isFinite(started)) age = nowMs - started; // 旧快照回退（进程龄，兼容窗）
	}
	return {
		// history-step 单：快照 turns（pi turn_start = agent loop 步）列改显「步」
		turns: typeof live.segmentTurns === "number" ? `${live.segmentTurns}步`
			: typeof live.turns === "number" ? `${live.turns}步` : "—",
		age: age !== null && Number.isFinite(age) ? fmtDuration(age) : "—",
		ctx: typeof live.ctxPercent === "number" ? `${Math.round(live.ctxPercent * 100)}%` : "—",
		model: live.model ?? "—",
	};
}

/**
 * 看板行调用态（单 B #3，2026-11-23 拍板）：回合内且快照报 currentTool 时，
 * 相位列缀「（tool: 摘要首段, 已进行时长）」。数据源 = activity-facts 的
 * currentTool（snapshot.ts tool_execution_start 记录，end 即清）。零 LLM。
 */
/**
 * 工具 id 类内部标识过滤（2026-12-01 追加②b 拍板）：bash jobId / deliveryId /
 * sessionId 等内部 id（形如 mx*-* / 纯 hash）不出现在呈现面——出类别名或省略。
 * 纯函数：命中 id 形态的词 → 类别名（tool 名）；否则原词。
 */
export function sanitizeToolBrief(brief: string, tool: string): string {
	const w = brief.trim();
	// 纯 hash（≥8 位十六进制/字母数字混排无语义）或 mx*- jobId 形态 → 类别名
	// mx 后至少一位字母数字再接 -段（真实 jobId：mx7f2a01bc-deliver 形态）；
	// 防误伤短语义词（如 mx1-abc 这类可读测试样本不作 id 过滤——宁缺勿假）。
	if (/^mx[\w]{6,}-[\w-]+$/.test(w) || /^[0-9a-f]{12,}$/i.test(w)) return tool;
	return w;
}

/**
 * 最新输出列取数（2026-12-01 追加②/③拍板，取代状态列缀 toolRunningTag）：
 * 回合内且快照报 currentTool 时 → 「工具名: 摘要, 时长」三层降级的第一层。
 * 明细瘦身三规（追加②）：a) 工具名双前缀去重（外层 tool 与内层 label 同名只显一次）；
 * b) 内部 id（jobId/deliveryId 等 mx*-* / 纯 hash）不出现在呈现面；
 * c) 明细 >20 字符截断为「工具名…, 时长」形态。零 LLM。
 */
/** in-turn 机械相位（四层降级②③门控）：streaming/settling 视为回合内；idle/未知不视。 */
function livePhaseInTurn(live: LiveStat | undefined): boolean {
	const p = live?.phase;
	return p === "running" || p === "streaming" || p === "settling";
}

/** 时长段：进行中不带「前」，已完成带「前」（追加③格式统一拍板）。 */
function ageTag(ms: number, done: boolean): string {
	return done ? `${fmtDuration(ms)}前` : fmtDuration(ms);
}

/**
 * tool-loop 重复计数（退化模式矩阵单，看板暴露层）：读现有 loopRing，从末尾
 * 向前数「归一化命令串相同 ∧ 输出指纹相同」的连续重复；≥2 才标（1 次不标——
 * 不告警、零副作用，纯呈现层标注）。形态：`（重复×N，输出不变）`。
 * 注意：环条目 normalized 已在采集时归一，此处直接比对。
 */
export function loopRepeatTag(live: LiveStat | undefined): string {
	const ring = live?.loopRing;
	if (!ring || ring.length === 0) return "";
	const last = ring[ring.length - 1];
	let count = 1;
	for (let i = ring.length - 2; i >= 0; i--) {
		if (ring[i].tool === last.tool && ring[i].normalized === last.normalized && ring[i].outputHash === last.outputHash && last.outputHash !== "") count++;
		else break;
	}
	return count >= 2 ? `（重复×${count}，输出不变）` : "";
}

/**
 * 最新输出列取数（2026-12-01 追加②③拍板终稿，四层降级）：
 * ① 回合内且快照报 currentTool → 「工具名: 摘要（时长）」（进行中不带「前」）；
 * ② 回合内无 currentTool 但有 lastTools → 最后一条 → 「工具名: 摘要（Nm前）」；
 * ③ 回合内连 lastTools 也没有 → 「生成中（段龄）」（段起点取数，无段起点如实空）；
 * ④ deliver 摘要（第三参传入）带「（Nh前）」相对时间后缀，有 at 数据才加）；⑤ 空。
 * ②③ 只在回合内显示（idle 冻结态不伪装成「正在跑」）。时间标记全部统一
 * 「相对时长 + 前」括号后缀形态（追加③拍板）；20 字截断与内部 id 过滤只对
 * 摘要段生效，时长段不参与截断。零 LLM。
 * 退化模式矩阵单（2026-12-02）：①② 命中时若 loopRing 显示同命令同输出连续
 * 重复 ≥2，追加「（重复×N，输出不变）」标注（矩阵 §六第 1 步：看板暴露，
 * 不依赖新信号、不告警）。
 */
export function latestOutputOf(
	live: LiveStat | undefined,
	nowMs: number,
	deliver?: { summary?: string; at?: string },
): string {
	const repTag = loopRepeatTag(live);
	const ct = live?.currentTool;
	if (ct?.startedAt) {
		const started = Date.parse(ct.startedAt);
		if (Number.isFinite(started)) {
			const brief = toolBrief(ct.summary, ct.tool);
			const core = brief ? `${ct.tool}: ${brief}` : `${ct.tool}`;
			return `${core}（${fmtDuration(nowMs - started)}）${repTag}`;
		}
	}
	if (livePhaseInTurn(live)) {
		const last = live?.lastTools?.[live.lastTools.length - 1];
		if (last?.at) {
			const at = Date.parse(last.at);
			if (Number.isFinite(at)) {
				const brief = toolBrief(last.summary, last.tool);
				const core = brief ? `${last.tool}: ${brief}` : `${last.tool}`;
				return `${core}（${ageTag(nowMs - at, true)}）${repTag}`;
			}
		}
		// ③ 生成中：段龄（segmentStartAt 单一来源；无段字段时退 startedAt 不妥——
		// 进程龄含空闲，宁缺勿假）
		const segStart = Date.parse(live?.segmentStartAt ?? "");
		if (Number.isFinite(segStart)) return `生成中（${fmtDuration(nowMs - segStart)}）`;
	}
	// ④ lastDeliverSummary + 相对时间后缀（有 at 数据才加；无时刻如实不加）
	const ds = deliver?.summary?.trim();
	if (ds) {
		const at = Date.parse(deliver?.at ?? "");
		return Number.isFinite(at) ? `${ds}（${ageTag(nowMs - at, true)}）` : ds;
	}
	return "";
}

/** 摘要段加工：双前缀去重 + 内部 id 过滤 + 20 字截断（时长段不参与）。 */
function toolBrief(summary: string | undefined, tool: string): string {
	const raw = (summary || tool).replace(/\s+/g, " ").trim();
	let brief = raw;
	const prefix = `${tool}: `;
	if (brief === tool) brief = "";
	else if (brief.startsWith(prefix)) brief = brief.slice(prefix.length);
	else {
		const m = /^(\S+):\s*(.+)$/.exec(brief);
		if (m && m[1] === tool) brief = m[2]!;
	}
	brief = sanitizeToolBrief(brief, tool);
	if (brief.length > 20) brief = `${brief.slice(0, 19)}…`;
	return brief;
}

/**
 * 旧状态列缀形态（toolRunningTag，2026-11-23 单 B #3）：2026-12-01 追加②/③拍板
 * 后状态列回归纯机械相位，工具明细移入最新输出列（latestOutputOf）。本函数退役，
 * 保留导出供历史测试与消费面平稳迁移（直通 latestOutputOf 的工具名+时长核心）。
 */
export function toolRunningTag(live: LiveStat | undefined, nowMs: number): string {
	const out = latestOutputOf(live, nowMs);
	if (!out) return "";
	// 旧形态包裹：以 （） 包起，保留「tool: brief, dur」结构（历史测试兼容面）
	return `（${out}）`;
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
		registryRole?: "pm" | "worker";
	};
	const base =
		rec.registryType === "auto-adopted" ? "自动"
		: rec.registryType === "attached" ? "手动-attach"
		: rec.registryManual ? "手动"
		: r.dispatched ? "派遣" : "自有";
	// 角色单字段化：来源分层（显式角色/钉定角色/初始角色）随启发式一并退役。
	return base;
}

/** 角色来源叠注（渲染层相位列后缀；角色修复单③ 三源可辨，判定失败不叠）。 */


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

/** 身份文本标签机械取自 registry（③ + 角色标记全覆盖拍板 2026-11-24）；不推断。 */
export type IdentityTag =
	| "管家（本会话）"
	| "工人（本会话）"
	| "本会话"
	| "管家"
	| "工人"
	| "";

export interface IdentityInput {
	label: string;
	sessionId?: string;
	project?: string;
	dispatched?: boolean;
	registryType?: string;
	registryManual?: boolean;
	/** 角色（角色单字段化：单字段现势字符串）。 */
	registryRole?: "pm" | "worker";
}

/**
 * 身份标签判定（机械取 registry，纯函数）：判定序 本会话 > PM=管家/worker=[工人]
 * （worker 身份列细分收平，2026-11-25 拍板：副管家/认领/派遣工人三态统一 [工人]，
 * 「我派的 vs 环境杂窗」不再区分显示——监督权是角色级；多管家口子留在数据层）。
 * selfSessionIds：本进程会话 id 集（含 lastSessionId 别名）。
 */
export function identityTagOf(
	r: IdentityInput,
	selfSessionIds?: ReadonlySet<string>,
): IdentityTag {
	const self = selfSessionIds?.has(r.sessionId ?? "") || selfSessionIds?.has(r.label);
	const role = r.registryRole;
	if (self) {
		// 角色标记全覆盖（2026-11-24 拍板）：本会话行带角色形态——本会话钉 pm →
		// [管家（本会话）]（2026-11-26 看板取数面归一单⑤：显示面词汇生态正字，pm 字面量
		// 只留窗名角色段与命令参数面）；本会话显式角色 worker → [工人（本会话）]；无身份/裸窗 →
		// [本会话]（现形态）。
		if (role === "pm") return "管家（本会话）";
		if (role === "worker") return "工人（本会话）";
		return "本会话";
	}
	if (role === "pm") return "管家";
	if (role === "worker") return "工人";
	return "";
}


/* ------------------------------------------------------------------ */
/* 身份标签取数（渲染面：机械取 registry，不推断）                      */
/* ------------------------------------------------------------------ */

import { registryPath, openRegistry } from "../registry.ts";
import { resolveRole } from "../role.ts";

/**
 * 身份标签取数（③ 2026-11-21 看板合一）：label → [本会话]/[管家]/[工人]，
 * 机械取 registry（角色解析 + 本会话会话 id），不推断。
 * worker 身份列细分收平（2026-11-25 拍板）：worker 恒 [工人]；副管家/认领/派遣
 * 不再区分显示（deputyLabels 显示面消费已随单退役，originSessionId/type/manual
 * 数据面保留——多管家口子留数据层，不留在显示层）。
 * registry 不可读时退空标签（看板仍可用，只不标身份）。
 */
export function identityTagResolver(selfSessionIds?: ReadonlySet<string>): (label: string) => IdentityTag {
	let tagByLabel = new Map<string, IdentityTag>();
	try {
		const reg = openRegistry(registryPath()).load();
		for (const rec of reg) {
			let tag: IdentityTag = "";
			try {
				// 角色单字段化：单字段 role 现势（缺省 worker）。判定序（2026-11-25
			// 身份链修复单）：role 先判死——pm 恒「管家」，type=auto-adopted/attached 不得
			// 覆盖（实测回归：else-if 链曾让认领压过管家）；worker 身份列细分收平
			//（2026-11-25 拍板）：副管家/认领/派遣工人 统一 [工人]。
			const role = resolveRole(rec);
			tag = role === "pm" ? "管家" : "工人";
			} catch {
				/* 角色判定失败不虚标 */
			}
			if (tag) tagByLabel.set(rec.label, tag);
		}
		if (selfSessionIds) {
			// 角色标记全覆盖（2026-11-24 拍板；2026-11-25 身份链修复单结构化）：本会话行按
			// registry 行 role 现势直接判（resolveRole），不再复用主循环的字符串 tag——
			// 判定序重排后「管家/工人」字符串链是隐式耦合，直接以角色为真值。
			const bySid = new Map(reg.map((rec) => [rec.sessionId, rec] as const));
			for (const sid of selfSessionIds) {
				const selfRec = bySid.get(sid);
				let selfTag: IdentityTag = "本会话";
				if (selfRec) {
					try {
						selfTag = resolveRole(selfRec) === "pm" ? "管家（本会话）" : "工人（本会话）";
					} catch {
						/* 角色判定失败回落纯 [本会话] */
					}
				}
				tagByLabel.set(sid, selfTag);
			}
		}
	} catch {
		/* registry 不可读：空标签（保守不虚标） */
	}
	return (label: string): IdentityTag => tagByLabel.get(label) ?? "";
}

/**
 * 渲染看板（③④⑤ 2026-11-21 看板合一拍板）：统一 [tab 看板]——计数行并集
 * `活窗 N · 异常 N`（2026-12-11 用户拍板头部瘦身：合计段删除；steward 视角加 `项目 N`）；
 * 明细 = 定宽对齐列表（身份/标签/项目/相位/轮数/龄/ctx/本行状态），
 * [本会话] 固定首行（本行状态恒空）；仅 ⚑/异常/欠账非零项目展开 rollup 行（steward）。
 * 旧 ●/■ fold 判定与「管家看板」常态注入退役（撤入按需 /steward-board）。
 * opts.detail：--detail 模式附回执三字段与 note 全文；opts.debtOnly = --debt 筛选。
 */
/** renderBoard opts 面完整形状（看板结构重构单 S1，2026-11-30）：**旧 opts 面冻结**——
 *  本类型是重构前参数面快照，S1 起禁止新增字段（review 红线，board-restructure 单）；
 *  消费方逐步迁 buildBoardModel + renderBoardText（domain/board/model.ts），
 *  S2 切换完成后本签名收敛为 (model, view)。
 */
export type BoardRenderOpts = {
		now?: string;
		nowMs?: number;
		recentWindowMs?: number;
		collapse?: boolean;
		detail?: boolean;
		debtOnly?: boolean;
		ownership?: OwnershipSummary;
		projectionDegraded?: string;
		/** 计数不可用（ledger-single-source-counting 单·件五，2026-11-29）：台账读失败
		 *  的 fail-closed 告警文案；在场时渲染「⚠ 计数不可用」行（头部计数不可信）。 */
		countingUnavailable?: string;
		project?: string;
		detailKind?: string;
		/** 身份标签集（registry 机械取）：label → tag；缺省不标身份列（空串）。 */
		identityOf?: (label: string) => IdentityTag;
		/** steward 视角：计数行加 `项目 N` + rollup 行展开。 */
		stewardView?: boolean;
		/** 无人值守标记（C 单，2026-11-30）：on 时头部计数行加「无人值守」；off 不显。 */
		unattended?: boolean;
		/** 护栏临时放开标记（/guard-off 单 2026-11-30）：窗未过期时头部计数行加
		 *  「护栏放开」（放开期间可见，不静默）；off 不显。 */
		guardOff?: boolean;
		/** bash 预算闸调整标记（/budget 单 2026-12-01）：override 非空时头部计数行加
		 *  「预算调整」（不静默；恢复默认/重启后消失）。 */
		budgetAdjusted?: boolean;
		/** 本会话行退出 label 查询输出（tab-board-debtids 单 ②）：label 过滤命中时置位，
		 *  本会话行不渲染（本会话状态在常规看板永远可得）。缺省 = 常规看板照旧。 */
		labelFiltered?: boolean;
		/** 异常信号集（watchdog 五信号现扫）；errStreak 窗口前提上下文。 */
		anomalyLabels?: Set<string>;
		anomalyWindows?: AnomalyWindowContext;
		/** U3 §3.4: unwritten obligation events held in memory (rendered as a counter N). */
		pendingEventWrites?: number;
		/** U3 §3.6: pending obligations for the obligation face (one line each). */
		obligations?: import("../obligations.ts").Obligation[];
		/** 自监控首行数据（本会话快照）：undefined = 无首行。identity 由装配出口经
		 * 本会话单行化（2026-11-26 看板取数面归一单③）：selfRow 自监控行概念整体退役——
 * 本会话窗在看板只渲染一行（即 registry 行），身份 identityTagOf 判 [本会话=管家]。
 * bash 预算标记（豁免 N · 拒 N）已随 budget-tag-retire 单 2026-11-27 退役（单回合
 * 生命周期错配 + 行动价值为零 + 写者/读者同监听 input 无顺序约定的竞态面根治）。
 * 渲染层零本会话行概念：行数据统一来自 rowsOverride。 */
	/** 本会话单行化判定集（2026-11-26 归一单③）：本会话窗即 registry 行——命中行换身份/轮数等，
	 *  不再单独渲染自监控行。预算标记（bashBudgetTag）已随 budget-tag-retire 退役。 */
	selfIds?: ReadonlySet<string>;
	selfIdentityTag?: IdentityTag;
	selfBudget?: SelfBudgetTag;
	/** 拍板单③：序号列数据（tab_board 全量视图）；缺省 = 不显示序号列。 */
		/** tab-id 单（2026-11-30；identity-key-closure 单键化）：序号列唯一取数源
		 *  sessionId → T 号；行无号（惰性待发）如实缺——渲染显「—」，不猜号。 */
		tabIdBySessionId?: Map<string, string>;
		/** 归属模型（2026-11-24 重构单）：本会话归属窗核对（存活核对三态）取数；缺省 = 不判失平。 */
		ownershipModel?: WindowOwnershipModel;
		/** 历史折叠行数（2026-11-25 双视角归一单）：tab_board full 限量经数据参数传入；
		 *  缺省 = zones.history.length 现算。消除「同刻 1 vs 2 单」双路径差。 */
		historyFold?: { shown: number; total: number };
		/** 派遣上下文回带单④：任务书查找（提醒行用）；缺省 = 提醒行降级形态不展开摘要。 */
		taskbookLookup?: (id: string) => { id: string; at?: string; summary: string } | undefined;
		/** 跨项目管家行瘦身（pm-row-minimal 单，2026-11-29）：本会话域项目（scope.kind
		 *  = "pm" 时的 scope.project）+ registry 路径——在场时他会话管家行
		 *（isForeignPmRoleRow 判定，复用 isPmRoleRow 行身份对账——行 sessionId 命中
		 * registry 现势 PM 记录）渲染为极简单行：
		 * 只留身份/标签/角色标/状态（活着没有），工作列（任务/待处置/最后回复）与
		 * wallclock 派生列（轮数/时长/ctx）全去。缺省 = 不瘦身（全列照旧）。 */
		homeProject?: string;
		foreignPmRegistryPath?: string;
		/** 瘦身判据引用形态（wake-gate-source-unify 单⑤ → guard-unify 腿 B 收口）：
		 *  调用方一次 registry load 产出的 sessionId→project 映射；在场时行级判定消费
		 *  引用（per-row openRegistry().load() 病灶消灭）。缺省 = isForeignPmRoleRow
		 *  自取。label→project 映射已删（label 不是身份）。 */
		foreignPmSessionMap?: Map<string, string>;
	};

/** 渲染核心（S1 结构重构单）：renderBoard 函数体原样搬移——旧签名 renderBoard 与
 *  新 model 层 renderBoardText 委托同一核心，逐字符等价由结构保证（fuzz 套件锁死）。
 */
import { deriveDeliverySnapshot, readAllDeliveryEvents } from "../delivery/ledger.ts";
import { renderQueueLines } from "./queue-line.ts";
import { stalledDeliveries, formatStallLines } from "../delivery/stall-query.ts";
import { probeDegradedNote as eventFaceProbeNote } from "../../core/event-probe.ts";
import type { RegistryRowPhysicalKey } from "../registry.ts";

function renderBoardCore(records: TabRecord[], opts?: BoardRenderOpts): string {
	const nowMs = opts?.nowMs ?? Date.now();
	const prefiltered0 = opts?.project ? records.filter((r) => r.project === opts.project) : records;
	// --debt 筛选（tab_board --debt 取数）：只看有处置欠账者（§15 保留）。
	const prefiltered = opts?.debtOnly ? prefiltered0.filter(hasDispositionDebt) : prefiltered0;
	const zones = boardZones(prefiltered, opts?.ownership);
	// 头部取数面收敛（wake-gate-source-unify 单①，2026-11-29）：他会话管家行（瘦身行，
	// isForeignPmRoleRow 同一判据）的 inCount/inQuestions/unread 不进头部 totals——
	// 「不跟踪他项目，只留可见性」；行仍渲染（活窗区/挂账区照旧）。与 boardChangeKey
	// 头部段取数面同源（同判据），禁止再出现「头部动、键不动」。
	const isForeign = (r: TabRecord): boolean =>
		opts?.homeProject !== undefined &&
		isForeignPmRoleRow(r, {
			homeProject: opts.homeProject,
			...(opts.foreignPmRegistryPath ? { registryPath: opts.foreignPmRegistryPath } : {}),
		});
	// 瘦身判据（单⑤）：引用映射在场即消费引用（零读盘），否则回落 isForeignPmRoleRow
	// 自取路径（旧行为，装配链未接线时兼容）。
	const slimBySession = (r: TabRecord): boolean =>
		opts?.foreignPmSessionMap
			? isForeignPmRoleRowByLabels(r, opts.foreignPmSessionMap, opts.homeProject)
			: isForeign(r);
	// 头部取数面收敛（单①）：他会话管家行的 inCount/inQuestions/unread 不进头部 totals
	//（「不跟踪他项目，只留可见性」）——**只收敛计数面，行仍渲染**（活窗区/挂账区照旧，
	// 瘦身形态不变）；与 boardChangeKey 头部段取数面同源（同判据），禁止「头部动、键不动」。
	const view = [...zones.live, ...zones.debt];
	const headerFace = view.filter((r) => !slimBySession(r));
	const live = zones.live.length;
	const anomalous = headerFace.filter((r) => isAnomalousRow(r, opts)).length;
	void view;
	const header =
		// 2026-12-11 user decisions (post-u4 header trim + obligations follow-up
		// deliverable 4): the totals AND the anomaly segment are by-products — the
		// per-obligation lines (义务·tab · kind · 龄 · ⏰ · ⚑) below are the judgement
		// basis; anomalies already show on the row status column (⚠异常). Header =
		// live window count + state suffixes only.
		`[tab 看板] 活窗 ${live}` +
		(opts?.unattended ? " · 无人值守" : "") +
		(opts?.guardOff ? " · 护栏放开" : "") +
		(opts?.budgetAdjusted ? " · 预算调整" : "") +
		(opts?.stewardView ? ` · 项目 ${new Set(view.map((r) => r.project || "?")).size}` : "") +
		// evfix unit (2026-12-08): event-face self-probe degraded note on the board
		// header (no new watchdog signal - red line). The render layer never runs
		// the probe (zero side effects), it only reads the degraded state.
		(eventFaceProbeNote() ?? "");
	if (prefiltered.length === 0) {
		// 格式终稿残留清理①（2026-11-24）：头部行全链路唯一——空表也只头部一行，
		// 不再追加 countsLine 同文重复；存活核对只在失平/tmux 不可用时输出（全平静默）。
		//（本会话单行化后空表早退不再有 selfRow 例外：本会话行即 registry 行，空 registry
		// 即真无行，不再为自监控行破例——2026-11-26 取数面归一单③。）
		const o = opts?.ownership;
		const ownershipLine = o
			? o.available
				? ownershipMismatch(opts.ownershipModel, { live: [] })
					? selfOwnedMismatchLine(opts.ownershipModel!, { live: [] })
					: undefined
				: `存活核对不可用（tmux 不可用；活窗计数保守沿用，未做归属判定）`
			: undefined;
		return (
			`${header}\n（本会话没有 tab 记录${opts?.project ? `（project 过滤：${opts.project}）` : ""}）` +
			(ownershipLine ? `\n${ownershipLine}` : "")
		);
	}
	// 定宽对齐列（④）：先拼原始列，再按各列最大显示宽度补空格（汉字宽 2）。
	const identityOf = opts?.identityOf ?? (() => "" as IdentityTag);
	// 本会话单行化（2026-11-26 归一单③）：本会话判定集与身份由装配出口传入——本会话窗
	// 即 registry 行，渲染层只按 selfIds 命中换身份/预算标记，不再渲染第二行。
	const selfIds_ = opts?.selfIds;
	// 本会话行退出 label 查询输出（tab-board-debtids 单 ②）：判定集在行循环前取出，
	// 供 labelFiltered 短路（不依赖 opts 自身可选链短路歧义）。
	const labelFiltered_ = opts?.labelFiltered === true;
	const selfIdentityTag = opts?.selfIdentityTag;
	const selfBudget = opts?.selfBudget;
	// collapse=false（--full/--detail）：全史展开（历史行仍可查，行为不变）；默认 = 活窗+挂账区。
	const listRows = opts?.collapse === false ? prefiltered : view;
	// 序号列（tab-id 口径，TAB-IDENTITY 规则 7；窗 id 退役单 2026-12-01 归一）：
	// 列值 = T 号（tabIdBySessionId 取数；判定键 = sessionId）；行尚无 T 号（惰性待发）
	// → 如实显「—」（不猜号）。序号列在场 = tabIdBySessionId 或归属模型在场（tab_board 全量视图）。
	const tabIdBySessionId = opts?.tabIdBySessionId instanceof Map ? opts.tabIdBySessionId : undefined;
	const showIndex =
		tabIdBySessionId !== undefined ||
		(opts?.ownershipModel?.available === true && opts.ownershipModel.windowIdBySessionId !== undefined && opts.ownershipModel.windowIdBySessionId.size > 0);
const indexCol = (label: string, row?: TabRecord): string => {
		if (!showIndex) return "";
		// T 号取数键 = 行 sessionId（主键）；无 sid 行回落行自带 tabId（考古呈现），不猜。
		const sid = (row as { sessionId?: string } | undefined)?.sessionId;
		return (sid ? tabIdBySessionId?.get(sid) : undefined) ?? row?.tabId ?? "—";
	};
	// 标签列瘦身（2026-12-01 用户拍板）：只显任务 slug——寻址段前缀（T 号）退役
	//（序号列已承担寻址，「所见即所寻址」由序号列独任）；②proj·role 段退役（身份列已
	// 承担角色）；③尾部 (sessionId) 短 id 退役（内部寻址信息不示人）。取数 = 行 label
	//（窗名真值）按 · 分隔取尾段；无 · 分隔回退原 label（不硬造）；空 label 回退原值。
	// tmux 窗名四段形态（formatWindowName）不动——窗名承担 tmux 侧寻址职责，受众不同。
	const labelSlugOf = (r: TabRecord): string => {
		const raw = r.label ?? "";
		if (raw.trim() === "") return raw;
		const i = raw.lastIndexOf("·");
		return i >= 0 ? raw.slice(i + 1) : raw;
	};
	interface RowCols {
		index: string;
		identity: string;
		label: string;
		phase: string;
		turns: string;
		age: string;
		ctx: string;
		pending: string;
		lastReply: string;
	}
	const rows: RowCols[] = [];
	// 本会话单行化（2026-11-26 取数面归一单③）：selfRow 自监控行整体退役——本会话窗
	// 只渲染一行（即其 registry 行），轮数/时长/上下文经 selfBudget 并入该行。
	// 预算标记退役归因（budget-tag-retire 2026-11-27，防复活）：写者 handlers 记账链
	// 与读者 board 渲染链同监听 input 事件、执行顺序无约定 → 渲染先跑读到上回合
	// 遗留计数（脏快照）；标记退役=读者消失=竞态面消灭。所有权边界原则：呈现面读
	// 跨模块写状态前必须自问「这值在我读到时还成立吗」。
	for (const r of [...listRows].sort((a, b) => urgencyRank(a) - urgencyRank(b))) {
		// 本会话行退出 label 查询输出（tab-board-debtids 单 ②）：源头剔除（列宽计量前），
		// label 过滤命中时本会话行完全不进表体。
		if (labelFiltered_ && selfIds_ != null && selfIds_.has((r as { sessionId?: string }).sessionId ?? r.label)) continue;
		const isSelf = selfIds_ != null && selfIds_.has((r as { sessionId?: string }).sessionId ?? r.label);
		// 跨项目管家行瘦身（pm-row-minimal 单）：他会话管家行只留「活着没有」——
		// 状态（含 ⚠异常/投影缺失标记，异常列行为不变——filterAnomalyLabelsByScope
		 // 已按域过滤指纹，此处呈现面照旧）；工作列与 wallclock 列全去。
		const slimForeignPm =
			opts?.homeProject !== undefined && slimBySession(r);
		const lc = slimForeignPm ? null : liveCols(r.live, nowMs);
		const tag = isSelf ? selfIdentityTag! : identityOf((r as { registryLabel?: string }).registryLabel ?? r.label);
		// 孤儿降级渲染分类（ledger-single-source-counting 单·件四/五，2026-11-29）：
		// 孤儿投递行不再独立成行——孤儿分类只影响渲染标注（状态列缀「孤儿账」），
		// 行仍按常规活窗/欠账分区规则进区（isLiveOrDebtRow 义务判据照旧）。
		// 状态列纯机械相位（2026-12-01 追加②/③拍板）：工具明细移出状态列入最新输出
		// 列（latestOutputOf）；孤儿账/投影缺失/异常标注保留（机械标注非工具明细）。
		const phase = `${mechPhaseOf(r)}${r.orphanDeliveryRow ? "（孤儿账）" : ""}${(r as { registryMissing?: boolean }).registryMissing ? "（投影缺失）" : ""}` +
			bMarkerTags(r.live, nowMs) +
			(isAnomalousRow(r, opts) ? " · ⚠异常" : "");
		rows.push({
			// T1561 修复沿革：取数键已键化为行 sessionId（label 不在键集）。
			index: indexCol((r as { registryLabel?: string }).registryLabel ?? r.label, r),
			// 身份列去方括号（2026-12-01 用户拍板）：tag 值域本身已含方括号语义的历史
			// 惯例（测试文案 [工人] 等）——纯显示，无解析依赖；直接用 tag 原值。
			identity: tag || "—",
			label: labelSlugOf(r),
			// bash 预算标记已退役（budget-tag-retire 2026-11-27）：相位不再旁缀「豁免 N · 拒 N」。
			phase,
			turns: slimForeignPm ? "" : isSelf && selfBudget?.turns !== undefined ? `${selfBudget.turns}步` : lc!.turns,
			age: slimForeignPm ? "" : isSelf && selfBudget?.age !== undefined ? selfBudget.age : lc!.age,
			ctx: slimForeignPm ? "" : isSelf && selfBudget?.ctx !== undefined ? selfBudget.ctx : lc!.ctx,
			// 任务列退役（2026-12-01 追加③修订拍板）：标签列 slug 已承担「是什么任务」
			//（与任务列 70%+ 重复），最新输出列已覆盖动态信息——两头不靠，砍掉。
			// activeTaskSummary 取数链同步退役（board.ts activeTaskSummaryOf）。
			pending: slimForeignPm ? "" : pendingCol(r),
			// 最新输出列（2026-12-01 追加②/③拍板，原「最后回复」改名）：三层降级取数
			// a) 最新工具调用摘要（latestOutputOf）b) 最新 deliver/中间叙述首行
			//（lastDeliverSummary，board.ts 回填）c) 都无则空。
			// 追加②③：四层降级——a) currentTool b) lastTools（回合内） c) 生成中
			// d) 最新 deliver 摘要+相对时间后缀（board.ts 回填 lastDeliverAt）。
			lastReply: slimForeignPm ? "" : (latestOutputOf(r.live, nowMs, { summary: r.lastDeliverSummary, at: r.lastDeliverAt }) || r.lastDeliverSummary || ""),
		});
	}
	// 紧急度排序（§15：⚑提问 > 活窗 > 欠账），--full/--detail 同序。
	// 列宽 = 各列最大显示宽度（表头参与计量）。
	// 表头列终稿（2026-11-24 拍板严格归一）：序号|身份|标签|状态|对话轮数|运行时长|上下文|备注
	// history-step 单（2026-12-03）：「对话轮数」列改「步数」——口径 = 快照 turns（pi
	// turn_start = agent loop 步），与 tab_history 的 step 坐标同源。
	// 九列终稿（2026-12-01 追加③修订拍板）：任务列退役（标签列 slug 承担「是什么」）
	// + 「最后回复」改名「最新输出」（三层降级取数）；十列沿革见 git blame 派遣上下文回带单⑤。
	const headCells = [showIndex ? "序号" : "", "身份", "标签", "状态", "步数", "运行时长", "上下文", "待处置", "最新输出"].filter(Boolean);
	const cellOf = (row: RowCols, i: number): string => {
		// 标签列呈现层翻译（标签列瘦身单 2026-12-01）：行推进时已由 labelSlugOf 完成
		// 「只显任务 slug」——此处直取不重复包裹。
		if (i === (showIndex ? 2 : 1)) return row.label;
		const picked = [row.index, row.identity, row.label, row.phase, row.turns, row.age, row.ctx, row.pending, row.lastReply].filter((_, j) => (j === 0 ? showIndex : true));
		return picked[i];
	};
	const widths = headCells.map((h, i) => Math.max(dispWidth(h), ...rows.map((row) => dispWidth(cellOf(row, i)))));
	const renderCols = (cells: string[]): string => cells.map((c, i) => padCol(c, widths[i])).join(" | ").trimEnd();
	// 图例行退役（2026-11-24 格式终稿：两行搞定——头部计数+表体；图例语义并入列名）。
	const lines: string[] = [header, renderCols(headCells)];
	for (const row of rows) {
		// 本会话行已在源头剔除（列宽计量前）；此处不再二次判。
		lines.push(renderCols(headCells.map((_, i) => cellOf(row, i))));
	}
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
		// 验收工作台改造（tab-board-debtids 单，2026-11-29 用户拍板）：detail 待处置
		// 逐条明细退役——验收（最高频用途）走 debtIds=true 纯清单；detail 降级为纯
		// 考古视图（Outcome/Changes/Open items/任务书指针/历史折叠保留不变），逐条
		// 部分只留一行计数 + debtIds 提示。
		for (const r of listRows) {
			if (r.outcome) lines.push(`    ${r.label} Outcome: ${r.outcome.replace(/\s+/g, " ").trim()}`);
			if (r.changes) lines.push(`    ${r.label} Changes: ${r.changes.replace(/\s+/g, " ").trim()}`);
			if (r.openItems && !isPlaceholderDebt(r.openItems)) lines.push(`    ${r.label} Open items: ${r.openItems.replace(/\s+/g, " ").trim()}`);
			if (r.pendingDeliveries && r.pendingDeliveries.length > 0) {
				const dp = detailPendingDeliveries(r, opts?.detailKind ? { kind: opts.detailKind } : undefined);
				const kindNote = opts?.detailKind ? `（kind=${opts.detailKind}：${dp.rows.length}/${dp.total}）` : `×${dp.rows.length}`;
				lines.push(`    ${r.label} 待处置${kindNote}（考古视图不列逐条明细；验收清单 tab_board debtIds=true）`);
			}
			// ④回执头提醒行（派遣上下文回带单，2026-11-25）：--detail 回执字段区同款一行。
			lines.push(`    ${r.label} ${taskbookReminderLine({ inReplyTo: (r as TabRecord).lastDeliverInReplyTo ?? null, ...((r as TabRecord).lastDeliverAt ? { at: (r as TabRecord).lastDeliverAt } : {}) }, opts?.taskbookLookup)}`);
		}
	}
	if ((opts?.historyFold ? opts.historyFold.total : zones.history.length) > 0 && opts?.collapse !== false) {
		const fold = opts?.historyFold
			? `…历史 ${opts.historyFold.total} 单（限显 ${opts.historyFold.shown}，--full 或 /tab_ledger 展开）`
			: `…历史 ${zones.history.length} 单（--full 或 /tab_ledger 展开）`;
		lines.push(fold);
	}
	if (opts?.ownership) {
		const o = opts.ownership;
		// 存活核对三态（2026-11-24 归属判定重构单，机械一致拍板①）：失平只在
			// 本会话归属窗集合内判定——活窗区行数 vs 本会话归属窗数（registry 行窗 + 本会话窗），
		// 他项目窗/无关窗不进本会话核对（旧口径数 tmux 全服务器窗 → 0≠6 式永久假失平，已废）。
		if (!o.available) {
			lines.push(`存活核对不可用（tmux 不可用；活窗计数保守沿用，未做归属判定）`);
		} else if (ownershipMismatch(opts.ownershipModel, zones)) {
			lines.push(selfOwnedMismatchLine(opts.ownershipModel!, zones));
		}
	}
	if (opts?.projectionDegraded) lines.push(`事件投影不可用（${opts.projectionDegraded}）：读数回退旧台账口径，未虚计`);
	// 计数不可用告警行（ledger-single-source-counting 单·件五，2026-11-29）：台账单源
	// 计数后，台账不可读 = fail-closed（计数清零静默即吞账）——渲染层如实告警，不猜。
	if (opts?.countingUnavailable) lines.push(`⚠ 计数不可用（台账不可读：${opts.countingUnavailable}）——义务计数不可信，不据此唤醒`);
	// DSM stall-query lines (design section 2.2, reconcile absorbed): the same id
	// stuck in the same state past its SLA lights a board row with the state name.
	// Presentation layer only (no new watchdog signals - red line).
	try {
		lines.push(...formatStallLines(stalledDeliveries([...deriveDeliverySnapshot().values()], nowMs)));
	} catch {
		/* event face unavailable: stall lines stay silent (read failure never breaks the board) */
	}
	// U3 §3.6: one line per pending obligation (tab, kind, age, overdue marker) —
	// the age is informational (the change key carries only overdue flipping).
	if (opts?.obligations?.length) {
		for (const o of opts.obligations) {
			const age = fmtOblAge(o.ageMs);
			lines.push(`义务·${o.label ?? o.sessionId} · ${o.kind}${o.overdue ? " ⏰超2h" : ""} · ${age}${o.dlId ? ` · ${o.dlId}` : ""}`);
		}
	}
	// U3 §3.4: unwritten obligation events — visible, never silent (in-memory
	// retry each tick; no degraded directory per P5).
	if (opts?.pendingEventWrites) lines.push(`⚠ 未落盘事件 ${opts.pendingEventWrites}（写入失败，内存重试中）`);
	// DSM queue lines (design 6.3, U2): QUEUED deliveries render from the ledger
	// (wait time / position / behind-reason from the birth event — zero probing).
	// Presentation layer only; the change-key face excludes durations (P8).
	// DSM queue lines (design 6.3, U2): QUEUED deliveries render from the ledger
	// (wait time / position / behind-reason from the birth event — zero probing).
	// Presentation layer only; the change-key face excludes durations (P8).
	try {
		const recs = deriveDeliverySnapshot();
		lines.push(...renderQueueLines(recs.values(), readAllDeliveryEvents(), nowMs).map((r) => r.line));
	} catch {
		/* event face unavailable: queue lines stay silent */
	}
	return lines.join("\n");
}

/** 渲染入口（旧签名，冻结）：委托 renderBoardCore，本体在核心函数内（S1 结构重构单）。
 *  opts 面冻结——新增字段禁止（review 红线）；消费方迁 model 层 renderBoardText。 */
export function renderBoard(records: TabRecord[], opts?: BoardRenderOpts): string {
	return renderBoardCore(records, opts);
}

/**
 * 看板判变键（假唤醒修复单 B，2026-11-28；pm-row-minimal 单 2026-11-29 瘦身列集
 * 同步）：渲染行集的**稳定列**序列——身份|标签|状态|任务|待处置|最后回复（剥离
 * 步数（旧称对话轮数）/运行时长/上下文 三个 wallclock 派生列）+ 历史/欠账折叠计数。与渲染面
 * 同源（消费同一 rows/集合），覆盖台账/快照行（投影指纹行集不含 ledger-only 行——
 * 渲染可见而指纹失明的差异即由此补齐）；wallclock 漂移天然不翻转。
 * **瘦身列集（pm-row-minimal 单）**：他会话管家行（isForeignPmRoleRow）的工作列
 * 已不渲染，行键同步只留标签|状态——瘦身行只剩状态列，状态不变则指纹不变
 * （任务/待处置/最后回复对他会话管家行不再是变化源，不引入新的漂移面）。
 * Change judgment: the inject judge (judgeBoardInject changeKey input) compares here; delivery content stays full-text.
 * **段集形态（wake-gate-source-unify 单②，2026-11-29 用户拍板「不要只记 hash」）：**
 * `boardChangeSegments` 返回稳定段集（rows/live/debt/hist/debtN/liveN…），
 * `boardChangeKey` = 同一次计算的 hash——判定用 hash、留痕用 `diffChangeSegments`
 * 的段级 diff 原文（`+pending:19→21`、`-<行键>|空闲`）；diff 必须由判定用的同一份段集
 * 算出（双真值源禁止）。字段名稳定，段值可截断。
 */
export interface BoardChangeSegments {
	/** 行段：`row:<label>|<稳定列>`（活窗+欠账+历史，排序稳定）。 */
	rows: string[];
	/** 计数段：`hist:N` / `debt:N` / `live:N` / `pending:N`（域内可见行 inCount 总和）。 */
	counters: string[];
}

/** 段集 → 判定 hash（与 diff 同源的唯一判定值）。 */
export function changeKeyHash(segs: BoardChangeSegments): string {
	return createHash("sha256").update([...segs.rows, ...segs.counters].join("\n"), "utf8").digest("hex").slice(0, 24);
}

/** 段级 diff（留痕原文，`+seg`/`-seg`；判定与留痕同源——同一份段集算出）。 */
export function diffChangeSegments(prev: BoardChangeSegments | undefined, next: BoardChangeSegments): string[] {
	if (!prev) return [];
	const p = new Set([...prev.rows, ...prev.counters]);
	const n = new Set([...next.rows, ...next.counters]);
	const out: string[] = [];
	for (const s of n) if (!p.has(s)) out.push(`+${s}`);
	for (const s of p) if (!n.has(s)) out.push(`-${s}`);
	return out;
}
const CHANGE_SEG_MAX = 80;

/** 稳定段拼装（判定与留痕同一出口；段值截断，字段名稳定）。 */
export function boardChangeSegments(
	records: TabRecord[],
	ownership?: OwnershipSummary,
	opts?: {
		homeProject?: string;
		registryPath?: string;
		countingUnavailable?: string;
		/** Anomaly face context: the ⚠ phase suffix in the row segment must be
		 *  computed with the same inputs as the rendered phase (I2: judgment and
		 *  render same-source) — anomaly labels keep moving the key even for
		 *  seat-excluded rows (self-caused exclusion unit, negative lock). */
		anomalyLabels?: Set<string>;
		anomalyWindows?: AnomalyWindowContext;
		/** Self-caused exclusion (unit 2026-12-09): rows dispatched by the caller's
		 *  own seat do not contribute to the change key — neither the row segments
		 *  NOR the counter segments (a worker row appearing must not flip live:N).
		 *  Rows stay rendered; only the change key ignores them. */
		excludeSessionIds?: ReadonlySet<string>;
	},
): BoardChangeSegments {
	// Self-caused exclusion: seat-dispatched rows leave the change key, EXCEPT
	// rows carrying a real change the PM must see — anomaly face (⚠) or an
	// obligation (pending delivery / ⚑ question / disposition debt). Those are
	// not "the dispatch's own consequence" and keep waking (supplementary
	// taskbook ② negative lock).
	const excluded = (r: TabRecord): boolean =>
		Boolean(r.sessionId && opts?.excludeSessionIds?.has(r.sessionId) &&
			!isAnomalousRow(r, { ...(opts?.anomalyLabels ? { anomalyLabels: opts.anomalyLabels } : {}), ...(opts?.anomalyWindows ? { anomalyWindows: opts.anomalyWindows } : {}) }) &&
			!hasRowObligation(r));
	const keyRecords = opts?.excludeSessionIds?.size ? records.filter((r) => !excluded(r)) : records;
	const wl = windowHeldLabels(ownership);
	const live: TabRecord[] = [];
	const debt: TabRecord[] = [];
	const history: TabRecord[] = [];
	for (const r of keyRecords) {
		if (!isLiveOrDebtRow(r)) history.push(r);
		else if (isWindowZoneRow(r, wl)) live.push(r);
		else if (r.status === "running" && wl && !hasRowObligation(r)) history.push(r);
		else debt.push(r);
	}
	const stable = (list: TabRecord[]): string[] =>
		list
			.map((r) => {
				const phase = `${mechPhaseOf(r)}${(r as { registryMissing?: boolean }).registryMissing ? "（投影缺失）" : ""}${isAnomalousRow(r, { ...(opts?.anomalyLabels ? { anomalyLabels: opts.anomalyLabels } : {}), ...(opts?.anomalyWindows ? { anomalyWindows: opts.anomalyWindows } : {}) }) ? " · ⚠异常" : ""}`;
				// 瘦身列集（pm-row-minimal 单）：他会话管家行只留标签|状态（工作列已不渲染，
				// 同步不进键——状态不变则指纹不变）。
				let cols: string;
				if (opts?.homeProject !== undefined && isForeignPmRoleRow(r, { homeProject: opts.homeProject, ...(opts.registryPath ? { registryPath: opts.registryPath } : {}) })) {
					cols = [r.label, phase].join("|");
				} else {
					// 判变键不含时长段（相对时间每 tick 变化，会把同状态判成变化）：不传 nowMs
					// 语义 = 不带时间后缀；live 缺省传 undefined，①②c 层不进键（相对时长不稳定）。
					const outBrief = (r as TabRecord).lastDeliverSummary ?? "";
					cols = [r.label, phase, pendingCol(r), outBrief].join("|");
				}
				return `row:${cols.length > CHANGE_SEG_MAX ? cols.slice(0, CHANGE_SEG_MAX - 1) + "…" : cols}`;
			})
			.sort();
	// 头部计数段（单①：与 renderBoard 头部 totals 取数面同源——他会话管家行不进
	// pending 段；键动 ⇔ 头部动，物理同源）。
	const visible = [...live, ...debt].filter(
		(r) => !(opts?.homeProject !== undefined && isForeignPmRoleRow(r, { homeProject: opts.homeProject, ...(opts.registryPath ? { registryPath: opts.registryPath } : {}) })),
	);
	const pendingTotal = visible.reduce((a, r) => a + countsOf(r).inCount, 0);
	const counters = [
		`hist:${history.length}`,
		`debt:${debt.length}`,
		`live:${live.length}`,
		`pending:${pendingTotal}`,
	];
	// 计数不可用段（ledger-single-source-counting 单·件五，2026-11-29）：pending 段
	// 与计数同源之外，计数不可用态本身进键——「计数不可用 ↔ 计数恢复」即变化
	// （fail-closed 态翻转必须被呈现面看见；countingUnavailable 文案含 reason，
	// reason 变化亦翻转，不静默）。
	const countingSeg = opts?.countingUnavailable ? `counting:unavailable` : `counting:ok`;
	// Queue change segments (design 6.5, U2): the change key excludes durations —
	// only (id, state, position, behind). The PM is woken only on: enqueued /
	// position changed / blocker changed / dequeued-or-expired (an empty queue
	// contributes no segment; the segment disappearing IS the flip).
	let queueSegs: string[] = [];
	try {
		const recs = deriveDeliverySnapshot();
		queueSegs = renderQueueLines(recs.values(), readAllDeliveryEvents(), Date.now()).map((r) => r.changeKey);
	} catch {
		/* event face unavailable: no queue segments (never breaks the change key) */
	}
	return { rows: [...stable(live), ...stable(debt), ...stable(history)], counters: [...counters, countingSeg, ...queueSegs] };
}

/* boardChangeKey/boardChangeKeyCompat 独立出口已退役（board-restructure S2 c8，
 * 2026-11-30 用户拍板「不要两条路径」）：判变唯一出口 = buildBoardModel().changeSegs
 * 的 changeKeyHash（I2 判变与渲染同源）；测试消费改 modelChangeKey（domain/board/model.ts）。 */

/**
 * 存活核对行——仅失平时输出（格式终稿残留清理①，2026-11-24）：全平（活窗区=窗口持有
 * 且无快照活跃/无主/死账/未判定）时调用方静默，不输出此行。
 */
/**
 * 存活核对三态判定（2026-11-24 归属判定重构单）：失平 = 活窗区行数 ≠ 本会话归属窗数。
 * 本会话归属窗集合 = registry 行持有的存活窗 + 本会话窗（TMUX_PANE 自证）；他项目窗/
 * 无关窗不进集合（机械一致拍板①：核对只在「本会话可归属」域内）。模型缺省
 *（tab_board 旧路径/单测未供）→ 不判（保守静默，不误报失平）。
 */
function ownershipMismatch(
	m: WindowOwnershipModel | undefined,
	zones: { live: TabRecord[] },
): boolean {
	if (!m?.available) return false;
	// 查表键 = 行 sessionId（identity-key-closure 单；board-same-view 单③口径沿革）：活窗区行
	// label 是窗名真值（T 形态，displayLabelFix 改写），registry 键是原 label——
	// 按 label 裸查表会 miss，把行窗不认作归属窗 → 本会话环境恒失平常驻噪音
	//（用户实证第 4 问）。与 T1561/identityOf 同款键族，标签同源化归一。
	return zones.live.length !==
		selfOwnedWindowCount(m, zones.live.map((r) => r.sessionId));
}

/** 失平核对行（本会话归属域口径）：活窗区 vs 本会话归属窗，失平才输出。 */
function selfOwnedMismatchLine(m: WindowOwnershipModel, zones: { live: TabRecord[] }): string {
	const owned = selfOwnedWindowCount(m, zones.live.map((r) => r.sessionId));
	const live = zones.live.length;
	return (
		`存活核对：活窗区 ${live} ${live === owned ? "=" : "≠"} 本会话归属窗 ${owned}` +
		`（registry 行窗 + 本会话窗；他项目窗不在核对域）` +
		(live > owned ? ` · 多 ${live - owned} 行（窗已关或无归属）` : owned > live ? ` · 少 ${owned - live} 行（窗在而看板无行）` : "")
	);
}

function ownershipMismatchLine(liveCount: number, debtCount: number, o: OwnershipSummary): string {
	return (
		`存活核对：活窗区 ${liveCount} ${liveCount === o.window ? "=" : "≠"} 窗口持有 ${o.window}（tmux 实窗）${o.unknown > 0 ? ` + 未判定 ${o.unknown}（保守计活窗区）` : ""}` +
		` · 挂账行 ${debtCount}` +
		` · 快照活跃 ${o.fresh}（无窗，不计活窗区）${o.orphaned > 0 ? ` · 无主快照 ${o.orphaned}${o.deadInferred > 0 ? ` + 台账死账 ${o.deadInferred}` : ""}（不计活窗区）` : ""}`
	);
}

/** U3 obligation age (informational; minutes under 1h, hours above). */
function fmtOblAge(ms: number): string {
	const m = Math.max(0, Math.round(ms / 60000));
	return m >= 60 ? `${Math.floor(m / 60)}h${m % 60}m` : `${m}m`;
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
/* ------------------------------------------------------------------ */
/* tab_ledger 只读工具（DESIGN-final §7 Phase 7）                      */
/* ------------------------------------------------------------------ */

export type TabTimelineEventKind =
	| "question"
	| "answered"
	| "report"
	| "exited"
	| "closed"
	// 补录十七（§6）：投递→处置时间线两事件（dispositions 由 tab_ledger 消费方注入）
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

/** tab_ledger full 视图默认限量（按 recency 倒序取最新）。 */
export const LEDGER_FULL_LIMIT_DEFAULT = 50;
/** tab_ledger full 视图单次封顶（超限报错，提示改用筛选/真源考古）。 */
export const LEDGER_FULL_LIMIT_CAP = 500;
/** tab_board full 展开默认限量。 */
export const BOARD_FULL_LIMIT_DEFAULT = 100;
/** tab_board full 展开单次封顶。 */
export const BOARD_FULL_LIMIT_CAP = 500;
/** tab_ledger 单字段（Outcome/Changes/Open items）截断长度；全文由 tab_history/events.jsonl 兜底。 */
export const LEDGER_FIELD_CAP = 120;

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
export function truncateLedgerField(s: string | undefined, cap = LEDGER_FIELD_CAP): string | undefined {
	if (s == null) return undefined;
	const one = s.replace(/\s+/g, " ").trim();
	return one.length > cap ? `${one.slice(0, cap)}…(${one.length} chars, 全文 tab_history 定点拉取)` : one;
}

/* ------------------------------------------------------------------ */
/* codemode 管线：结构化台账出口（tab_ledger outputSchema 数据面）        */
/* ------------------------------------------------------------------ */

/** 投递账目结构化条目（CODEMODE-PIPELINE §1.1：id/kind/state 必备，管线消费字段为准）。 */
export interface LedgerDelivery {
	id: string;
	kind: string;
	state: string;
	summary?: string;
	settledAt?: string;
	manual?: boolean;
}

/** 结构化 tab 条目（精简字段：管线消费面；人读长字段 outcome/changes/openItems/timeline 不进）。 */
export interface LedgerStructuredTab {
	label: string;
	project: string;
	status: string;
	role?: "pm" | "worker";
	pendingQuestions?: number;
	deliveries: LedgerDelivery[];
}

/** codemode 脚本从 tab_ledger 拿到的结构化台账（structuredContent 形状）。 */
export interface LedgerStructuredView {
	generatedAt: string;
	summary: { total: number; running: number; pendingDeliveries: number; pendingQuestions: number };
	tabs: LedgerStructuredTab[];
	reconcile?: { lostDeliveries: number; reportedThisRun: number; tabs: string[]; skipped?: string };
	/** 计数一路化单③（2026-11-29）：哨兵互核缺口面（缺口必报警；一致 = 字段缺失）。 */
	sentinel?: { gaps: number; byDirection?: [string, number][]; alertedThisRun?: number; skipped?: string };
}

/**
 * 结构化台账出口（tab_ledger 工具的 structuredContent 面，CODEMODE-PIPELINE 拍板单）：
 * 从 ledgerView 的渲染视图裁剪出管线消费字段——deliveries 只含未 voided 的账目
 * （投影 unacked（含 manual，逐条带标记）∪ 台账非终态非死信），state = 处置档位；
 * manual/voided/终态照实呈现（模板过滤逻辑在脚本层/单测断言，工具不替脚本做判定）。
 * pendingDeliveries（可定位性已分流）并入 deliveries；台账独有条目按 settledAt 归并去重。
 * 纯函数可单测。
 */
export function structuredLedgerView(
	view: ReturnType<typeof ledgerView>,
	opts?: { reconcile?: LedgerStructuredView["reconcile"] },
): LedgerStructuredView {
	const summaryPendingDeliveries = view.tabs.reduce(
		(acc, t) => acc + (t.deliveries?.pending ?? 0),
		0,
	);
	return {
		generatedAt: view.generatedAt,
		summary: {
			total: view.summary.total,
			running: view.summary.running,
			pendingDeliveries: summaryPendingDeliveries,
			pendingQuestions: view.summary.pendingQuestions,
		},
		tabs: view.tabs.map((t) => {
			const seen = new Set<string>();
			const deliveries: LedgerDelivery[] = [];
			// 投影侧待处置（unacked 并集产物，含 manual 标记）优先；台账侧逐条补缺（去重按 id）。
			for (const pend of t.pendingDeliveries ?? []) {
				if (seen.has(pend.id)) continue;
				seen.add(pend.id);
				const m = pend as typeof pend & { manual?: boolean };
				deliveries.push({ id: pend.id, kind: pend.kind, state: "待处置", ...(pend.summary ? { summary: pend.summary } : {}), ...(pend.settledAt ? { settledAt: pend.settledAt } : {}), ...(m.manual === true ? { manual: true } : {}) });
			}
			for (const rec of t.deliveryRecords ?? []) {
				if (seen.has(rec.id) || rec.voided) continue; // 死信防御性剔除（口径同 countPendingDeliveries）
				seen.add(rec.id);
				const manual = (rec as DeliveryRecord & { manual?: boolean }).manual === true;
				deliveries.push({ id: rec.id, kind: rec.kind, state: rec.disposition, ...(rec.summary ? { summary: rec.summary } : {}), ...(rec.settledAt ? { settledAt: rec.settledAt } : {}), ...(manual ? { manual: true } : {}) });
			}
			const role = (t as LedgerTab & { registryRole?: "pm" | "worker" }).registryRole;
			return {
				label: t.label,
				project: t.project,
				status: t.status,
				...(role ? { role } : {}),
				...(t.pendingQuestions ? { pendingQuestions: t.pendingQuestions } : {}),
				deliveries,
			};
		}),
		...(opts?.reconcile ? { reconcile: opts.reconcile } : {}),
	};
}

/** codemode 管线 §1.1 schema（tab_ledger outputSchema）：与 structuredLedgerView 形状对齐（单测断言）。 */
export const LEDGER_OUTPUT_SCHEMA = {
	type: "object" as const,
	properties: {
		generatedAt: { type: "string" as const },
		summary: {
			type: "object" as const,
			properties: {
				total: { type: "number" as const },
				running: { type: "number" as const },
				pendingDeliveries: { type: "number" as const },
				pendingQuestions: { type: "number" as const },
			},
			required: ["total", "running", "pendingDeliveries", "pendingQuestions"],
		},
		tabs: {
			type: "array" as const,
			items: {
				type: "object" as const,
				properties: {
					label: { type: "string" as const },
					project: { type: "string" as const },
					status: { type: "string" as const },
					role: { type: "string" as const, enum: ["pm", "worker"] },
					pendingQuestions: { type: "number" as const },
					deliveries: {
						type: "array" as const,
						items: {
							type: "object" as const,
							properties: {
								id: { type: "string" as const },
								kind: { type: "string" as const },
								state: { type: "string" as const },
								summary: { type: "string" as const },
								settledAt: { type: "string" as const },
								manual: { type: "boolean" as const },
							},
							required: ["id", "kind", "state"],
						},
					},
				},
				required: ["label", "project", "status", "deliveries"],
			},
		},
		reconcile: { type: "object" as const },
	},
	required: ["generatedAt", "summary", "tabs"],
};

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

/** tab_ledger 条目：TabRecord 全量字段 + 该 tab 的事件时间线。 */
export interface LedgerTab {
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
	/** codemode 管线（structuredLedgerView 取数）：未 voided 的台账处置记录（含终态/欠账/追问）。 */
	deliveryRecords?: DeliveryRecord[];
	/** 未处置投递（单 2 可发现性，board.ts 取数并入）：逐条带 id + 机械摘要。 */
	pendingDeliveries?: { id: string; kind: string; settledAt?: string; summary?: string }[];
	/** 来源叠注（annotateRegistrySource 并入；structuredLedgerView 的 role 取数面）。 */
	registryRole?: "pm" | "worker";
	/** 存活反投影·标签同源化：label 为 tmux 窗名真值时保留的 registry 原 label。 */
	registryLabel?: string;
	/** Self-window physical key backfill (board-assembly-regression ②): TMUX_PANE
	 *  self-evidenced, in-memory view field. Layer-1 door type (gate 2 scan 2). */
	windowId?: RegistryRowPhysicalKey;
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
export function ledgerView(
	records: TabRecord[],
	events: TabTimelineEvent[],
	now?: string,
	dispositions?: DeliveryRecord[],
	opts?: { full?: boolean; limit?: number; since?: string; status?: string; debt?: boolean; fieldCap?: number },
): { generatedAt: string; summary: Record<TabStatus, number> & { total: number; pendingQuestions: number }; tabs: LedgerTab[]; history?: { total: number; shown: number }; bounds?: { mode: "workset" | "full"; limit?: number; since?: string; fieldCap: number } } {
	const full = opts?.full ?? true; // 缺省 = 旧全量行为（工具层显式传 false 走工作集）
	const fieldCap = opts == null ? undefined : (opts.fieldCap ?? LEDGER_FIELD_CAP); // 旧签名不截字段（兼容）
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
		const lim = resolveFullLimit(opts.limit, LEDGER_FULL_LIMIT_DEFAULT, LEDGER_FULL_LIMIT_CAP);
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
			text: `投递 ${rec.id} · kind:${rec.kind}${rec.turn != null ? ` · 第 ${rec.turn} 轮（tab_history 回合标签，非步号）` : ""}`,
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
	const tabs: LedgerTab[] = pool.map((r) => {
		counts[r.status]++;
		pending += r.pendingQuestions ?? 0;
		// 关闭审计事件（tab_close 写入台账字段，tab_ledger 时间线机械呈现）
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
			...(fieldCap != null && r.outcome ? { outcome: truncateLedgerField(r.outcome, fieldCap) } : r.outcome ? { outcome: r.outcome } : {}),
			...(fieldCap != null && r.changes ? { changes: truncateLedgerField(r.changes, fieldCap) } : r.changes ? { changes: r.changes } : {}),
			...(fieldCap != null && r.openItems ? { openItems: truncateLedgerField(r.openItems, fieldCap) } : r.openItems ? { openItems: r.openItems } : {}),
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
		bounds: { mode: full ? ("full" as const) : ("workset" as const), ...(full ? { limit: resolveFullLimit(opts.limit, LEDGER_FULL_LIMIT_DEFAULT, LEDGER_FULL_LIMIT_CAP) } : {}), ...(opts.since ? { since: opts.since } : {}), fieldCap: fieldCap ?? LEDGER_FIELD_CAP },
	};
}

/* unified 骨架面已整体退役（2026-11-24 /compact 对齐重构单）：摘要内核 = pi 原生
 * compact()（七段/UPDATE/split-turn/文件清单全同源），拼装在 unified-compaction.ts。 */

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

/**
 * 已呈现异常机械重建（机械对账拍板 E，2026-11-24）：presentedAnomaly 原是纯内存
 * Map——跨进程/重启后另一进程看不到本进程已呈现过什么，未查看异常数（E2）在
 * 多进程部署下口径不一致。改机械可持久化口径：重建源 = 异常信号本身（现扫五
 * 信号）× 投影 lastReadAt——信号已 firing 且投影行有 lastReadAt（真实查看过）
 * → 视为已呈现（呈现时刻取 lastReadAt，催办时钟锚点同源）；无 read 记录 →
 * 未呈现（催办时钟从首次注入重新起算）。重建只补缺不覆盖（本进程已有登记的
 * 指纹不动——它是更精确的第一手事实）。
 *
 * 输入 = 现扫异常信号（kind/tabLabel）× 投影行 lastReadAt；纯函数可单测。
 */
export function rebuildPresentedAnomaly(
	map: Map<string, string>,
	signals: { kind: string; tabLabel: string }[],
	lastReadAtByLabel: (label: string) => string | undefined,
): number {
	let added = 0;
	for (const sg of signals) {
		const fp = `anom:${sg.kind}:${sg.tabLabel}`;
		if (map.has(fp)) continue; // 本进程已有登记：第一手事实，不动
		const lr = lastReadAtByLabel(sg.tabLabel);
		if (!lr) continue; // 无查看记录：未呈现，留给首次注入登记
		map.set(fp, lr);
		added++;
	}
	return added;
}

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
/* 唤醒角色门禁（补录三十·追加单，2026-11-17 拍板 B）                    */
/* ------------------------------------------------------------------ */

/**
 * 唤醒角色门禁（纯函数；idle tick 与 input 搭便车两条注入线同用一判）。
 * 沿革：
 *  - 补录三十·追加单（2026-11-17 拍板 B）：原「被派遣 tab 不做 idle 推送」一刀切
 *    改为按 registry 钉定角色判——原「!dispatched → allow(origin)」是 identity 未区分
 *    「手动窗 vs 派遣方」时代的产物。
 *  - board-role-visibility（2026-11-27 夜用户拍板）：**看板注入只有 PM可见**。
 *    手动新增的窗口（无身份进程，= 本扩展看不见的手动 pi）与工人一律禁言；
 *    「工人兼派遣来源」不再放行（2026-11-24「无身份≠PM」null 行语义改 worker 后
 *    本函数 !dispatched 分支未跟上，手动窗因此漏看板——本单收严）。工人的看板
 *    需求由 /tab-board 手动查询保留（人的通道，不受角色门禁），不进注入。
 * 现行四态：
 *   ① 钉定角色 role=pm → 放行（PM须能自我唤醒看板；先于手动窗判定——PM 行
 *      可能无 originSessionId，dispatched=false 但已任命，不能误杀）；
 *   ② dispatched=false（手动窗/无身份进程，无行或行无钉定角色）→ deny
 *      （unmanaged-window）；
 *   ③ 钉定角色 role=worker → deny（worker-pinned，一律禁言）；
 *   ④ 无 role 字段老记录/读不到 → 保守 deny（legacy-no-role）。
 *   ④ 否决必须留痕（调用方以返回 reason 落 wake-gate 事件，source 标明注入线）。
 * 注入内容防线不在此函数：推送内容仍只含看板、不携带正文（pushBoard 既有纪律）。
 */
export interface IdleRoleGateInput {
	/** 派遣形态在身（身份单账本：selfTabRecord 命中行；false = 手动窗/无身份进程）。 */
	dispatched: boolean;
	/** registry 钉定角色（readPinnedRole）；undefined = 老记录/读不到 → 保守禁言。 */
	pinned: "pm" | "worker" | undefined;
}

export function idleRoleGate(i: IdleRoleGateInput): { allow: boolean; reason: string } {
	// PM 任命先于手动窗判定：PM 行可能无 originSessionId（dispatched=false），
	// 只看钉定角色——已任命即放行。
	if (i.pinned === "pm") return { allow: true, reason: "pinned-pm" };
	// 手动窗（无 registry 行）≠ origin：origin 指派遣方，无行进程不是（2026-11-24
	// 「无身份≠PM」同款语义；2026-11-27 收严单落实为看板注入禁言）。
	if (!i.dispatched) return { allow: false, reason: "unmanaged-window" };
	if (i.pinned === "worker") return { allow: false, reason: "worker-pinned" };
	return { allow: false, reason: "legacy-no-role" };
}

/* ------------------------------------------------------------------ */
/* 会话异常态暂停注入（角色修复单②，2026-11-18 拍板）                    */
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
 * 背景（2026-11-18 上午实证）：PM连续 16 次长动作硬扛只读查证，吃满软提醒仍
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
/* 监督门禁（origin 角色件：回合预算 / watchdog，2026-11-17 家族收口单） */
/* ------------------------------------------------------------------ */

/**
 * 监督门禁（纯函数）：判定本进程是否该启用「origin 侧自我监督组件」
 * （回合预算软提醒、watchdog 常驻扫描）。
 *
 * 背景（「派遣标记一刀切」家族，2026-11-17 用户拍板收口）：这些组件原用
 * `!dispatched`（env 标记时代的一刀切）——派遣 tab 升格为 PM/origin后仍被当作
 * 工人禁用，实证后果：①PM零预算提醒 ②PM名下 ⚑ 滞留 1.5h 无人催办
 * （watchdog 缺位）。拍板口径 = 按**角色**判，与 idleRoleGate 同一套钉定角色语义：
 *   ① 无派遣标记 → origin：启用；
 *   ② 钉定角色 role=pm → 启用（PM 收任务书仍是 pm，钉定角色恒定性见 roleOf）；
 *   ③ 钉定角色 role=worker → 不启用（工人不是指挥角色，预算管的是指挥角色；
 *      tab 侧自身异常走 errorWatcher 原路）；
 *   ④ 无 role 字段老记录/读不到 → 保守回退现行为（不启用），下次被供给写钉定角色
 *      后自然获得新语义（写点只 set-if-absent，不改历史）。
 * 注意 watchdog 的 `dispatched` 维度（派遣 vs origin）与角色维度是两回事，
 * 本函数只回答「要不要起监督件」，不动 dispatched 的任何含义。
 */
export interface SupervisionRoleGateInput {
	/** 派遣形态在身（身份单账本：selfTabRecord 命中行；false = origin，恒启用）。 */
	dispatched: boolean;
	/** registry 钉定角色（readPinnedRole）；undefined = 老记录/读不到 → 保守不启用。 */
	pinned: "pm" | "worker" | undefined;
}

export function supervisionRoleGate(i: SupervisionRoleGateInput): { enabled: boolean; reason: string } {
	// 无身份≠PM（2026-11-24 拍板）：dispatched 与无行进程不再同义——无行 = 裸 pi，
	// 不装监督面（原 origin 分支语义被取代：origin 指派遣方，无行进程不是）。
	if (!i.dispatched) return { enabled: false, reason: "unmanaged-window" };
	if (i.pinned === "pm") return { enabled: true, reason: "pinned-pm" };
	if (i.pinned === "worker") return { enabled: false, reason: "worker-pinned" };
	return { enabled: false, reason: "legacy-no-role" };
}
