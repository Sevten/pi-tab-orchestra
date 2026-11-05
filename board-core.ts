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

export type TabStatus = "running" | "reported" | "exited";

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
		openItems: grabSection(body, "Open items") ?? undefined,
		lastAt: fallbackAt,
	};
}

/** 取骨架小节的首行（`Outcome: ...`；其余行忽略——看板只要一行结论）。 */
function grabSection(body: string, name: string): string | null {
	const m = body.match(new RegExp(`^${name}\\s*[:：][ \\t]*(.+)$`, "m"));
	return m ? m[1].trim() : null;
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
			const parsed = parseReportMessage(text);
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

	// 未答问题数：tab-question 减去已送达的 tab-relay（按提问编号 n 配对，同 rebuildPending 思路）
	for (const [label, ns] of questions) {
		const pending = [...ns].filter((n) => !relays.has(n)).length;
		if (pending > 0) {
			const rec = byLabel.get(label);
			if (rec) rec.pendingQuestions = pending;
		}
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

/** 把快照（在跑的 tab）合并进记录：快照有、台账没有 → running 占位。 */
export function mergeSnapshots(records: TabRecord[], snapshots: { label: string; project: string; phase: string }[]): TabRecord[] {
	const out = [...records];
	for (const s of snapshots) {
		const hit = out.find((r) => r.label === s.label);
		if (hit) continue;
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
};

/** 渲染看板文本：顶部统计行 + 每 tab 一行。 */
export function renderBoard(records: TabRecord[], opts?: { now?: string }): string {
	const counts = { running: 0, reported: 0, exited: 0 } as Record<TabStatus, number>;
	for (const r of records) counts[r.status]++;
	const header =
		`[tab 看板] 共 ${records.length} 个 tab：在跑 ${counts.running} · 已回执 ${counts.reported} · 已自退 ${counts.exited}` +
		(opts?.now ? ` · @ ${opts.now}` : "");
	if (records.length === 0) return `${header}\n（本会话没有 tab 记录）`;
	const lines = records.map((r) => {
		const bits: string[] = [`${r.label} (${r.project || "?"}) — ${STATUS_TEXT[r.status]}`];
		if (r.status === "reported") bits.push(r.outcome || "（回执无 Outcome 行）");
		if (r.status === "exited" && r.exitedAt) bits.push(`退于 ${r.exitedAt}`);
		if (r.changes) bits.push(`改动: ${oneLine(r.changes)}`);
		if (r.openItems) bits.push(`挂账: ${oneLine(r.openItems)}`);
		if (r.pendingQuestions) bits.push(`未答问题×${r.pendingQuestions}`);
		return bits.join(" · ");
	});
	return `${header}\n${lines.join("\n")}`;
}

function oneLine(s: string): string {
	return s.replace(/\s+/g, " ").trim().slice(0, 120);
}
