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

export type TabStatus = "running" | "reported" | "exited" | "closed";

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
	/** 未答问题数（tab-question 减去已送达的 tab-relay）。 */
	pendingQuestions?: number;
	/** origin 侧关闭（tab_close，2026-11-08 处置面）：谁、为何、何时。 */
	closedAt?: string;
	closedBy?: string;
	closedReason?: string;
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
	const touch = (label: string, patch: Partial<TabRecord> & { project?: string }, at: string) => {
		const prev = byLabel.get(label);
		byLabel.set(label, {
			label,
			project: patch.project ?? prev?.project ?? "",
			status: patch.status ?? prev?.status ?? "running",
			outcome: patch.outcome ?? prev?.outcome,
			changes: patch.changes ?? prev?.changes,
			openItems: patch.openItems ?? prev?.openItems,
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
				}, parsed.lastAt);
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
	snapshots: { label: string; project: string; phase: string; lastEventAt?: string }[],
	opts?: { now?: number; freshCutoffMs?: number },
): TabRecord[] {
	const now = opts?.now ?? Date.now();
	const freshMs = opts?.freshCutoffMs ?? 30 * 60 * 1000;
	const out = [...records];
	for (const s of snapshots) {
		if (out.some((r) => r.label === s.label)) continue;
		const at = Date.parse(s.lastEventAt ?? "");
		if (!Number.isFinite(at) || now - at > freshMs) continue; // 无时间戳=未知来源，保守跳过
		out.push({ label: s.label, project: s.project, status: "running", lastAt: "" });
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
};

/** 老化近窗 env（小时）：结束 tab 超窗折叠，默认 24h。 */
export const BOARD_RECENT_ENV_VAR = "PI_PPS_BOARD_RECENT_H";
export const BOARD_RECENT_DEFAULT_H = 24;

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
 * 占位文本判定：「无/none/无挂账」类（可带句读、可带"备注：…"尾注）不算真挂账。
 * 误伤案例：hubs-git-init 的 openItems="无。备注：…"字面非空，被豁免永久常驻；
 * 真挂账（如"6 条建议"）不匹配此模式，照常豁免。
 */
const PLACEHOLDER_DEBT_RE = /^(?:无挂账|没有挂账|无|没有|none|n\/a)\s*[。．.;，,！!？?]?\s*(?:备注[:：]?.*)?$/i;

export function isPlaceholderDebt(v: string | undefined | null): boolean {
	if (!v) return true;
	return PLACEHOLDER_DEBT_RE.test(v.trim());
}

/**
 * 老化判定：已结束（回执/自退）且无挂账、无未答问题、时间可解析且早于近窗
 * → 入折叠池。在跑 tab、带挂账/未答者（监督线索不丢）、时间未知者（保守）
 * 永不老化。挂账/未答为占位文本（"无"类）视同空，不豁免。
 */
export function isAged(r: TabRecord, nowMs: number, recentWindowMs: number): boolean {
	if (r.status === "running") return false;
	if (!isPlaceholderDebt(r.openItems) || (r.pendingQuestions ?? 0) > 0) return false;
	const t = Date.parse(r.lastAt);
	if (!Number.isFinite(t)) return false;
	return nowMs - t > recentWindowMs;
}

/** 渲染看板文本：顶部统计行 + 每 tab 一行。
 *  老化分层（opts.nowMs/recentWindowMs 提供时启用）：在跑 + 近窗内结束 +
 *  带挂账/未答者全文常驻；更早的已结束 tab 折叠为一行统计（计数+最早日期，
 *  全史查看 /board --all）。台账真源不动。 */
export function renderBoard(
	records: TabRecord[],
	opts?: { now?: string; nowMs?: number; recentWindowMs?: number },
): string {
	const counts = { running: 0, reported: 0, exited: 0, closed: 0 } as Record<TabStatus, number>;
	for (const r of records) counts[r.status]++;
	const header =
		`[tab 看板] 共 ${records.length} 个 tab：在跑 ${counts.running} · 已回执 ${counts.reported} · 已自退 ${counts.exited}` +
		(opts?.now ? ` · @ ${opts.now}` : "");
	if (records.length === 0) return `${header}\n（本会话没有 tab 记录）`;
	const nowMs = opts?.nowMs;
	const win = opts?.recentWindowMs;
	const lines: string[] = [];
	const aged: TabRecord[] = [];
	for (const r of records) {
		if (nowMs !== undefined && win !== undefined && isAged(r, nowMs, win)) {
			aged.push(r);
			continue;
		}
		const bits: string[] = [`${r.label} (${r.project || "?"}) — ${STATUS_TEXT[r.status]}`];
		if (r.status === "reported") bits.push(r.outcome || "（回执无 Outcome 行）");
		if (r.status === "exited" && r.exitedAt) bits.push(`退于 ${r.exitedAt}`);
		if (r.status === "closed") bits.push(`关于 ${r.closedAt ?? "?"}${r.closedBy ? ` by ${r.closedBy}` : ""}${r.closedReason ? `（${oneLine(r.closedReason)}）` : ""}`);
		if (r.changes) bits.push(`改动: ${oneLine(r.changes)}`);
		if (!isPlaceholderDebt(r.openItems)) bits.push(`挂账: ${oneLine(r.openItems!)}`);
		if (r.pendingQuestions) bits.push(`未答问题×${r.pendingQuestions}`);
		lines.push(bits.join(" · "));
	}
	if (aged.length > 0) {
		const earliest = aged
			.map((r) => Date.parse(r.lastAt))
			.filter((t) => Number.isFinite(t))
			.reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY);
		const date = Number.isFinite(earliest) ? new Date(earliest).toISOString().slice(0, 10) : "?";
		const withDebt = aged.filter((r) => !isPlaceholderDebt(r.openItems) || (r.pendingQuestions ?? 0) > 0).length;
		lines.push(
			`…另有 ${aged.length} 个已结束 tab 早已近窗（最早 ${date}）已折叠${withDebt ? `（${withDebt} 个带挂账，异常）` : ""}；全史查看 /board --all`,
		);
	}
	return `${header}\n${lines.join("\n")}`;
}

function oneLine(s: string): string {
	return s.replace(/\s+/g, " ").trim().slice(0, 120);
}

/* ------------------------------------------------------------------ */
/* portfolio 只读工具（DESIGN-final §7 Phase 7）                      */
/* ------------------------------------------------------------------ */

/** 台账事件时间线的一条：机械提取自会话条目，零 LLM。 */
export interface TabTimelineEvent {
	/** 事件归属 tab（展示标签）。 */
	label: string;
	at: string;
	kind: "question" | "answered" | "report" | "exited" | "closed";
	/** 一行摘要（问题/答案/回执结论/自退原因）。 */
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
	outcome?: string;
	changes?: string;
	openItems?: string;
	pendingQuestions?: number;
	timeline: TabTimelineEvent[];
}

/** 组装结构化台账视图：统计 + 每 tab 全字段 + 时间线（事件按条目序）。 */
export function portfolioView(
	records: TabRecord[],
	events: TabTimelineEvent[],
	now?: string,
): { generatedAt: string; summary: Record<TabStatus, number> & { total: number; pendingQuestions: number }; tabs: PortfolioTab[] } {
	const buckets = new Map<string, TabTimelineEvent[]>();
	for (const ev of events) {
		const list = buckets.get(ev.label) ?? [];
		list.push(ev);
		buckets.set(ev.label, list);
	}
	const counts = { running: 0, reported: 0, exited: 0, closed: 0 } as Record<TabStatus, number>;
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
			...(r.outcome ? { outcome: r.outcome } : {}),
			...(r.changes ? { changes: r.changes } : {}),
			...(r.openItems ? { openItems: r.openItems } : {}),
			...(r.pendingQuestions ? { pendingQuestions: r.pendingQuestions } : {}),
			timeline: buckets.get(r.label) ?? [],
		};
	});
	return {
		generatedAt: now ?? new Date().toISOString(),
		summary: { total: records.length, running: counts.running, reported: counts.reported, exited: counts.exited, closed: counts.closed, pendingQuestions: pending },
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
 * 填槽 prompt：骨架四段（挂账/决定/偏好/线索），累积式——继承上一张卡仍
 * 有效条目 + 追加新增 + 标注撤销（每次压缩产出全量合并卡，非增量）。
 * 有界双保险之一：字数约束写进 prompt（渲染端 clamp 兜底）。
 */
export function skeletonInstructions(previousCard?: string): string {
	const prev = previousCard?.trim()
		? `\n\n## 上一张压缩看板（累积基线）\n继承其仍有效条目；已完成的标注“（已完成）”，已撤销的标注“（已撤销）”；再追加本次新增。输出全量合并后的卡，不是增量。\n---\n${previousCard.trim()}\n---`
		: "";
	return `你在为一次上下文压缩填写固定骨架的看板。严格按以下四段输出，段序固定；某段没有内容就整段省略（不要输出空段标题）。每条一行；这是全量合并卡，不是本次增量。

【挂账】未完成事项清单（对账心态：BACKLOG.md 有而对话无进展的标“（对话无进展）”，对话有而 BACKLOG 缺的标“（BACKLOG 缺）”）。每条 ≤60 字。
【决定】已拍板的决定，每条 = 决定 + 一句理由 +（若适用）commit/文件指针。每条 ≤80 字。
【偏好】本次会话新表达的用户偏好与纪律，每条 ≤60 字；应写入 AGENTS.md 的条目末尾加“→AGENTS”（只标记，不自动写入）。
【线索】未落盘的对话细节线索，只留指针级一句话（谁/哪条分支/什么主题），最多 8 条，每条 ≤60 字，详情靠会话 JSONL grep 兜底。

不要输出任何其他内容（无开场白、无结尾、无 markdown 代码块）。${prev}`;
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
		const capped = head.startsWith("【线索】") ? body.slice(0, 8) : body;
		out.push([head, ...capped].join("\n"));
	}
	return out.join("\n");
}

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
export const COMPACT_IDLE_DEFAULT_MIN = 25;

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
