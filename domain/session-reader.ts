/**
 * session-reader — P3 tab_history 的读侧。
 *
 * 设计（DESIGN-final §3.3.4，▲已决 2026-11-04）：
 * - 薄适配层：复用 pi 公开导出 parseSessionEntries / buildContextEntries /
 *   sessionEntryToContextMessages 重建活动路径与压缩摘要，格式兼容随 pi 同版本升级；
 * - 轮次编号：所选路径（root→leaf）上的顶层 user 消息，从 1 数起，纯文件可重建；
 * - 树形会话：分支是一等公民——tree 视图枚举全部分支（叶子），branchLeaf 选定回放，
 *   游标为 (branchLeaf, totalRounds) 二元组；
 * - 截断预算（借鉴 pi truncate 范式：双限制先到先赢、截断必带账、中段保头尾）：
 *   单条 truncateMiddle + 单行限长 / 单轮 500 行 20KB / 全局 2000 行 50KB（超预算丢最老轮并标注）。
 * - 护栏：IO 与解析异常降级诚实——原样附带错误并计数，当作输入退化而不是崩溃。
 */

import {
	parseSessionEntries,
	buildContextEntries,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";

export type HistoryView = "summary" | "messages" | "full" | "tree" | "raw";

export interface TurnMessage {
	role: "user" | "assistant" | "toolResult" | "compaction";
	/** assistant 消息的步号（history-step 单：step = 分支上 assistant message 条目序号，1 起） */
	step?: number;
	/** 已拼好的文本（user/assistant 文本块；toolResult 为内容摘要） */
	text: string;
	/** 模型调用错误（stopReason=error）：原文 + 起始（补录四④兜底） */
	errorMessage?: string;
	at?: string;
	/** 来源 entry id（toolResult：完整内容 entryId 直达拉取，单 B #8） */
	entryId?: string;
	/** provider stopReason（abn-turn-end 判据源；正常 "stop" 不写，省体积） */
	stopReason?: string;
	/** assistant 的工具调用（full 视图展开） */
	toolCalls?: Array<{ name: string; args: string }>;
	toolName?: string;
	isError?: boolean;
}

export interface TurnRecord {
	turn: number;
	messages: TurnMessage[];
}

/** raw 视图条目（补录二十九：压缩/事件类排查显影）：活动路径逐 entry 一行。 */
export interface RawEntryRecord {
	/** 所在轮次（第 N 个 user 消息所在轮，1 起；首个 user 消息之前为 0）——只作标签 */
	turn: number;
	/** 步号（history-step 单）：assistant message 条目序号；toolResult 归属其 toolCall 所在 assistant 消息；首个 assistant 之前为 0 */
	step: number;
	id: string;
	type: string;
	timestamp?: string;
	/** 按类型渲染的关键字段行 */
	text: string;
}

export interface BranchInfo {
	leafId: string;
	isCurrent: boolean;
	/** 该分支路径上的轮次总数（标签口径：user 消息数） */
	turnCount: number;
	/** 该分支路径上的步数（assistant message 条目数） */
	stepCount: number;
	/** 路径上最后一条消息的摘要 */
	lastText: string;
	/** 相对查询路径在第几轮分叉（1 起）；同路径为 null */
	forkTurn: number | null;
}

export interface SessionReading {
	turns: TurnRecord[];
	totalRounds: number;
	/** 活动路径步数（assistant message 条目数）——tab_history 的主坐标 */
	totalSteps: number;
	/** 实际读取的分支 leaf（缺省 = 活动路径 = 文件末条 entry） */
	branchLeaf: string | null;
	branches: BranchInfo[];
	/** 不在所读路径上的 entry 条数（tree 视图枚举用） */
	offPathEntries: number;
	/** 活动路径逐条 entry（raw 视图取数；顺序 = 上下文重建顺序） */
	rawEntries: RawEntryRecord[];
	/** 活动路径上最后一次压缩点（无压缩为 null）——entryId 寻址与压缩感知报错用 */
	compaction: { id: string; firstKeptEntryId?: string; tokensBefore?: number } | null;
	/** 压缩归档段条目（路径上 firstKeptEntryId 之前的部分，重建上下文已省略；raw+entryId 直达用） */
	archivedEntries: RawEntryRecord[];
	/** 解析时跳过的损坏行数 */
	parseSkipped: number;
	/** 活动路径末条 entry 时间（ISO）；空文件 undefined。判活元信号（单 B #12）。 */
	lastEntryAt?: string;
	/** 活动路径末条 assistant 消息的 stopReason（无 assistant 消息或正常 "stop" = undefined；abn-turn-end 判据源）。 */
	lastStopReason?: string;
}

export interface HistoryOptions {
	view: HistoryView;
	/** 起步（inclusive，1-based）。旧 fromTurn/toTurn 已删除（history-step 单）：步是唯一坐标，回合只作标签。 */
	fromStep?: number;
	toStep?: number;
	/** raw=custom：显式显影 custom/custom_message 条目（默认隐藏，不占步号） */
	rawCustom?: boolean;
	/** 条目寻址起点（raw 视图 `[#id]` 前缀里的 id，免疫压缩重排；可带可不带 `#` 前缀） */
	entryId?: string;
	tail?: number;
	branchLeaf?: string;
	/** 内容锚定过滤（history-step 单条目化）：只保留命中的条目（messages/full 为 assistant 块，raw 为 entry），不再整回合返回 */
	q?: string;
	/**
	 * 作者过滤（COMM-ARCH-V2 §4）："user" = 只保留含用户直通回复
	 * （`[reply from user …]` 前缀）的轮——轮内本就成对含 tab 紧随的回复。
	 */
	from?: "user";
}

/** 用户直通回复前缀（questions.ts 写入，历史读侧只做前缀匹配）。 */
export const HISTORY_USER_PREFIX = "[reply from user ";

// ---- 截断预算（可注入覆盖，测试用） ----

export const BUDGET = {
	/** 单行最大长度 */
	line: 500,
	/** 单条消息最大字符数（中段截断） */
	message: 6000,
	/** 单轮：行数 / 字节 */
	turnLines: 500,
	turnBytes: 20 * 1024,
	/** 全局：行数 / 字节 */
	totalLines: 2000,
	totalBytes: 50 * 1024,
} as const;

// ---- 总量硬上限（history-step 单⑧，env 可调）----

export function historyMaxBytes(): number {
	const n = Number(process.env["PI_PPS_HISTORY_MAX_BYTES"]);
	return Number.isFinite(n) && n > 0 ? n : 8 * 1024;
}

export function historyMaxEntries(): number {
	const n = Number(process.env["PI_PPS_HISTORY_MAX_ENTRIES"]);
	return Number.isFinite(n) && n > 0 ? n : 200;
}

export function capLine(line: string, max = BUDGET.line): string {
	if (line.length <= max) return line;
	return `${line.slice(0, max)}…[line truncated, ${line.length} chars]`;
}

export function truncateMiddle(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const half = Math.floor(maxChars / 2);
	return `${text.slice(0, half)}\n…[${text.length - maxChars} chars truncated]…\n${text.slice(text.length - half)}`;
}

function textBlocks(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && (b as { type?: string }).type === "text")
		.map((b) => b.text)
		.join("\n");
}

/** 单 B #8：单条 toolResult 结果体最大字符数（超限截断+提示，防 ctx 爆炸）。 */
export const TOOL_RESULT_MAX_CHARS = 4000;

/** 结果体截断保护：超限中段截断并附「完整内容可按 entryId 拉取」提示。 */
export function clipToolResult(text: string, entryId?: string): string {
	if (text.length <= TOOL_RESULT_MAX_CHARS) return text;
	const hint = entryId
		? `…[toolResult 截断：原 ${text.length} 字符；完整内容用 view="raw" + entryId="${entryId}" 拉取]`
		: `…[toolResult 截断：原 ${text.length} 字符；完整内容用 view="raw" 定位 entryId 后拉取]`;
	const half = Math.floor(TOOL_RESULT_MAX_CHARS / 2);
	return `${text.slice(0, half)}\n${hint}\n${text.slice(text.length - half)}`;
}

/** 截断单条消息文本：先单行限长，再中段截断。 */
export function clipMessage(text: string): string {
	const lines = text.split("\n").map((l) => capLine(l));
	return truncateMiddle(lines.join("\n"), BUDGET.message);
}

// ---- 本地时区渲染（单 B #1，2026-11-23 拍板）：全视图时间戳本地时区化。----
// pi 无时区配置项；扩展侧渲染层转换。形态 `01:54:40+08`（HH:MM:SS+偏移小时）。

/** ISO/可解析时间 → 本地时区短形态 `HH:MM:SS+H`（同日省日期；不可解析原样返回）。 */
export function fmtLocalTime(ts: string | number | undefined): string {
	if (ts == null || ts === "") return "?";
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return String(ts);
	const p = (n: number) => String(n).padStart(2, "0");
	const offMin = -d.getTimezoneOffset();
	const sign = offMin >= 0 ? "+" : "-";
	const offH = Math.abs(Math.round(offMin / 60));
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${offH}`;
}

// ---- raw 视图（补录二十九：compaction/custom 等条目显影）----

function briefJson(value: unknown): string {
	try {
		return clipMessage(JSON.stringify(value ?? null));
	} catch {
		return clipMessage(String(value));
	}
}

/** 按 entry 类型渲染关键字段行（纯函数，单测直打）。 */
export function rawEntryLine(entry: SessionEntry): string {
	switch (entry.type) {
		case "message": {
			const msg = entry.message as { role?: string; content?: unknown; stopReason?: string };
			const first = textBlocks(msg.content).split("\n")[0] ?? "";
			const stop = msg.stopReason && msg.stopReason !== "stop" ? ` stopReason=${msg.stopReason}` : "";
			// 单 B #2（2026-11-23 拍板）：assistant 摘要补 toolCall 名+参数摘要（含
			// timeout）——「僵死 vs 长调用」误诊根治：看 raw 行即知模型宣布了什么调用。
			let calls = "";
			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				const parts = msg.content
					.filter((b): b is { type: string; name?: string; arguments?: Record<string, unknown> } =>
						typeof b === "object" && b !== null && (b as { type?: string }).type === "toolCall" && typeof (b as { name?: unknown }).name === "string")
					.map((b) => {
						const args = b.arguments ?? {};
						const to = args["timeout"];
						const argBrief = typeof to === "number" ? `timeout ${to}s` : Object.keys(args).slice(0, 2).join(",") || "";
						return `${b.name}${argBrief ? `(${argBrief})` : ""}`;
					});
				if (parts.length) calls = ` toolCall: ${parts.join(" + ")}`;
			}
			return `role=${msg.role ?? "?"}${stop}${calls} ${clipMessage(first)}`;
		}
		case "compaction": {
			const c = entry as { summary?: string; tokensBefore?: number; firstKeptEntryId?: string; details?: unknown };
			const summaryFirst = (c.summary ?? "").split("\n")[0] ?? "";
			return (
				`tokensBefore=${c.tokensBefore ?? "?"} firstKeptEntryId=${c.firstKeptEntryId ?? "?"} ` +
				`summary=${clipMessage(summaryFirst)}` +
				(c.details != null ? ` details=${briefJson(c.details)}` : "")
			);
		}
		case "custom": {
			const c = entry as { customType?: string; data?: unknown };
			return `customType=${c.customType ?? "?"} data=${briefJson(c.data)}`;
		}
		case "custom_message": {
			const c = entry as { customType?: string; content?: unknown };
			return `customType=${c.customType ?? "?"} ${clipMessage(textBlocks(c.content).split("\n")[0] ?? "")}`;
		}
		case "branch_summary": {
			const c = entry as { fromId?: string; summary?: string };
			return `fromId=${c.fromId ?? "?"} summary=${clipMessage((c.summary ?? "").split("\n")[0] ?? "")}`;
		}
		default: {
			const { id: _i, parentId: _p, timestamp: _t, ...rest } = entry as unknown as Record<string, unknown>;
			return `${entry.type} ${briefJson(rest)}`.trim();
		}
	}
}

// ---- 路径与轮次 ----

function pathToRoot(entries: SessionEntry[], leafId: string | null): SessionEntry[] {
	const byId = new Map(entries.map((e) => [e.id, e]));
	const path: SessionEntry[] = [];
	let cur = leafId ? byId.get(leafId) : entries.length ? entries[entries.length - 1] : undefined;
	while (cur) {
		path.push(cur);
		cur = cur.parentId ? byId.get(cur.parentId) : undefined;
	}
	return path.reverse();
}

function isUserEntry(e: SessionEntry): boolean {
	return e.type === "message" && (e as { message?: { role?: string } }).message?.role === "user";
}

function isAssistantEntry(e: SessionEntry): boolean {
	return e.type === "message" && (e as { message?: { role?: string } }).message?.role === "assistant";
}

function entryText(e: SessionEntry): string {
	const m = (e as { message?: { content?: unknown } }).message;
	return textBlocks(m?.content);
}

/** 数路径上（含 root→leaf）的顶层 user 消息数 = 轮次总数。 */
export function countPathTurns(entries: SessionEntry[], leafId?: string): number {
	return pathToRoot(entries, leafId ?? null).filter(isUserEntry).length;
}

// ---- 分支枚举 ----

function enumerateBranches(entries: SessionEntry[], readingLeaf: string | null): BranchInfo[] {
	if (entries.length === 0) return [];
	const children = new Map<string, SessionEntry[]>();
	for (const e of entries) {
		if (e.parentId) {
			const list = children.get(e.parentId) ?? [];
			list.push(e);
			children.set(e.parentId, list);
		}
	}
	const leaves = entries.filter((e) => !(children.get(e.id) ?? []).length);
	const readingPathIds = new Set(pathToRoot(entries, readingLeaf).map((e) => e.id));
	return leaves.map((leaf) => {
		const path = pathToRoot(entries, leaf.id);
		const turnCount = path.filter(isUserEntry).length;
		const stepCount = path.filter(isAssistantEntry).length;
		// 分叉点：从 leaf 沿父链走，第一个落在查询路径上的 entry
		let divergence: SessionEntry | null = null;
		let walk: SessionEntry | undefined = leaf;
		while (walk) {
			if (readingPathIds.has(walk.id)) {
				divergence = walk;
				break;
			}
			walk = walk.parentId ? entries.find((e) => e.id === walk!.parentId) : undefined;
		}
		// forkTurn：分叉 entry（含）之前路径上的轮次
		let forkTurn: number | null = null;
		if (divergence && divergence.id !== leaf.id) {
			const dIdx = path.findIndex((e) => e.id === divergence!.id);
			forkTurn = path.slice(0, dIdx + 1).filter(isUserEntry).length;
		}
		// 末条消息摘要：优先 assistant 文本
		let lastText = "";
		for (let i = path.length - 1; i >= 0; i--) {
			const role = (path[i] as { message?: { role?: string } }).message?.role;
			if (role === "assistant" || role === "user") {
				lastText = entryText(path[i]);
				break;
			}
		}
		return {
			leafId: leaf.id,
			isCurrent: leaf.id === (readingLeaf ?? entries[entries.length - 1].id),
			turnCount,
			stepCount,
			lastText,
			forkTurn,
		};
	}).sort((a, b) => (a.isCurrent === b.isCurrent ? b.turnCount - a.turnCount : a.isCurrent ? -1 : 1));
}

// ---- 主读取：content → turns ----

export function loadReading(content: string, branchLeaf?: string): SessionReading {
	const parsed = parseSessionEntries(content);
	const entries = parsed.filter((e): e is SessionEntry => e.type !== "session");
	const skipped = parsed.length - entries.length;
	// leaf 缺省 = 文件末条 entry（pi 的缺省逻辑在 SessionManager 层，builder 需要显式传入）
	const defaultLeaf = entries.length ? entries[entries.length - 1].id : null;
	// 单 B #10（2026-11-23 拍板）：branchLeaf 前缀容错——只给前 8 位等短前缀时，
	// 在全部分支 leaf 唯一匹配时自动补全（与 entryId 可选 # 前缀同类容错）。
	let leaf = branchLeaf ?? defaultLeaf;
	if (branchLeaf && !entries.some((e) => e.id === branchLeaf)) {
		// 叶子 = 无孩子的 entry；前缀唯一命中才自动补全（多义/零命中保持原样走报错）。
		const leafIds = entries.filter((e) => !entries.some((x) => x.parentId === e.id)).map((e) => e.id);
		const matches = leafIds.filter((id) => id.startsWith(branchLeaf));
		if (matches.length === 1) {
			leaf = matches[0];
		} else if (matches.length === 0) {
			// 叶子无命中时放宽到全体 entry 前缀（树中非叶条目也可能是合法 leaf 目标）
			const all = entries.filter((e) => e.id.startsWith(branchLeaf)).map((e) => e.id);
			if (all.length === 1) leaf = all[0];
		}
	}
	// 校验 branchLeaf 存在（不存在时诚实报错，不静默回退活动路径）
	if (branchLeaf && !entries.some((e) => e.id === leaf)) {
		throw new Error(`branchLeaf "${branchLeaf}" not found in session file`);
	}
	const leafId = leaf;

	const ctxEntries = buildContextEntries(entries, leafId);
	const readingPathIds = new Set(pathToRoot(entries, leafId).map((e) => e.id));

	const turns: TurnRecord[] = [];
	let current: TurnRecord | null = null;
	// history-step 单：步号只计 assistant message 条目（1 起）；toolResult 归属其 toolCall 所在 assistant 消息。
	let stepCounter = 0;
	let lastAssistantStep = 0;
	for (const entry of ctxEntries) {
		const msgs = sessionEntryToContextMessages(entry);
		for (const msg of msgs) {
			const role = msg.role;
			const entryId = typeof (entry as { id?: unknown }).id === "string" ? (entry as { id: string }).id : undefined;
			if (role === "user") {
				current = { turn: turns.length + 1, messages: [] };
				turns.push(current);
				const uts = typeof (msg as { timestamp?: unknown }).timestamp === "string" || typeof (msg as { timestamp?: unknown }).timestamp === "number" ? String((msg as { timestamp?: unknown }).timestamp) : undefined;
				current.messages.push({ role: "user", text: textBlocks((msg as { content?: unknown }).content), ...(uts ? { at: uts } : {}) });
			} else if (role === "assistant" && current) {
				stepCounter++;
				lastAssistantStep = stepCounter;
				const content = (msg as { content?: unknown }).content;
				const text = textBlocks(content);
				const calls = Array.isArray(content)
					? content
							.filter(
								(b): b is { type: "toolCall"; name: string; arguments: unknown } =>
									typeof b === "object" && b !== null && (b as { type?: string }).type === "toolCall",
							)
							.map((b) => ({
								name: b.name,
								args: JSON.stringify(b.arguments ?? {}).slice(0, BUDGET.line),
							}))
					: undefined;
				// 补录四④：末回合 stopReason=error 的错误原文兜底（直显而非空白）
				const stopReason = (msg as { stopReason?: string }).stopReason;
				const errorMessage = typeof (msg as { errorMessage?: unknown }).errorMessage === "string" ? (msg as { errorMessage: string }).errorMessage : undefined;
				const ts = typeof (msg as { timestamp?: unknown }).timestamp === "string" || typeof (msg as { timestamp?: unknown }).timestamp === "number" ? String((msg as { timestamp?: unknown }).timestamp) : "";
				current.messages.push({
					role: "assistant",
					text,
					step: stepCounter,
					...(entryId ? { entryId } : {}),
					...(errorMessage ? { errorMessage, at: ts } : {}),
					...(stopReason === "error" && !errorMessage ? { errorMessage: "(provider error, no message)", at: "" } : {}),
					...(stopReason && stopReason !== "stop" ? { stopReason } : {}),
					...(ts ? { at: ts } : {}),
					...(calls ? { toolCalls: calls } : {}),
				});
			} else if (role === "toolResult" && current) {
				const r = msg as { toolName?: string; isError?: boolean; content?: unknown };
				current.messages.push({
					role: "toolResult",
					text: textBlocks(r.content),
					toolName: r.toolName,
					isError: r.isError,
					...(lastAssistantStep ? { step: lastAssistantStep } : {}),
					...(entryId ? { entryId } : {}),
				});
			} else if ((msg as { role?: string }).role === "system" && current) {
				// 压缩摘要等系统级注入：如实标注，不冒充对话
				current.messages.push({ role: "compaction", text: textBlocks((msg as { content?: unknown }).content) });
			}
		}
	}

	const offPathEntries = entries.filter((e) => !readingPathIds.has(e.id)).length;
	// abn-turn-end 判据源：活动路径末条 assistant 的 stopReason（倒扫 raw；仅非正常 stop 携带）
	let lastStopReason: string | undefined;
	for (let i = ctxEntries.length - 1; i >= 0; i--) {
		const msg = (ctxEntries[i] as { message?: { role?: string; stopReason?: string } }).message;
		if (msg?.role === "assistant") {
			lastStopReason = msg.stopReason && msg.stopReason !== "stop" ? msg.stopReason : undefined;
			break;
		}
	}
	// raw 视图取数（补录二十九）：活动路径逐条 entry（上下文重建顺序），轮次归属 =
	// 此前出现的 user 消息数（首个 user 前为 0）。compaction/custom 等在此显影。
	const rawEntries: RawEntryRecord[] = [];
	let rawTurn = 0;
	let rawStep = 0;
	for (const e of ctxEntries) {
		const msgs = sessionEntryToContextMessages(e);
		if (msgs.some((m) => m.role === "user")) rawTurn++;
		if (msgs.some((m) => m.role === "assistant")) rawStep++;
		// custom 条目不占步号（history-step 单③）；compaction/其他条目也不占步号。
		rawEntries.push({
			turn: rawTurn,
			step: rawStep,
			id: e.id,
			type: e.type,
			timestamp: typeof (e as { timestamp?: unknown }).timestamp === "string" ? (e as { timestamp: string }).timestamp : undefined,
			text: rawEntryLine(e),
		});
	}
	return {
		turns,
		totalRounds: turns.length,
		totalSteps: stepCounter,
		branchLeaf: leafId ?? (entries.length ? entries[entries.length - 1].id : null),
		branches: enumerateBranches(entries, leafId),
		offPathEntries,
		rawEntries,
		parseSkipped: skipped,
		/** 单 B #12：活动路径末条 entry 时间（ISO，渲染层本地时区化）——判活元信号。 */
		lastEntryAt: (() => {
			const last = ctxEntries[ctxEntries.length - 1] as { timestamp?: unknown } | undefined;
			return typeof last?.timestamp === "string" ? last.timestamp : undefined;
		})(),
		/** abn-turn-end 判据源：活动路径末条 assistant 的 stopReason（倒扫，遇 assistant 即定；非正常 stop 才携带）。 */
		...(lastStopReason ? { lastStopReason } : {}),
		compaction: (() => {
			// 活动路径上最后一次压缩（与 buildContextEntries 的取口径一致）
			const onPath = pathToRoot(entries, leafId);
			let last: SessionEntry | null = null;
			for (const e of onPath) if (e.type === "compaction") last = e;
			if (!last) return null;
			const c = last as unknown as { id: string; firstKeptEntryId?: string; tokensBefore?: number };
			return { id: c.id, ...(c.firstKeptEntryId != null ? { firstKeptEntryId: c.firstKeptEntryId } : {}), ...(c.tokensBefore != null ? { tokensBefore: c.tokensBefore } : {}) };
		})(),
		archivedEntries: (() => {
			// 归档段：压缩点 firstKeptEntryId 之前的路径条目（含压缩点本身不算）。
			// 仅 raw 视图 + entryId 命中归档段时展示（已归档不冒充现行上下文）。
			const onPath = pathToRoot(entries, leafId);
			const comp = onPath.filter((e) => e.type === "compaction").at(-1) as
				| { id: string; firstKeptEntryId?: string }
				| undefined;
			if (!comp?.firstKeptEntryId) return [];
			const keptIdx = onPath.findIndex((e) => e.id === comp.firstKeptEntryId);
			if (keptIdx < 0) return [];
			let t = 0;
			let s = 0;
			return onPath.slice(0, keptIdx).map((e) => {
				const ms = sessionEntryToContextMessages(e);
				if (ms.some((m) => m.role === "user")) t++;
				if (ms.some((m) => m.role === "assistant")) s++;
				return {
					turn: t,
					step: s,
					id: e.id,
					type: e.type,
					...(typeof (e as { timestamp?: unknown }).timestamp === "string" ? { timestamp: (e as { timestamp: string }).timestamp } : {}),
					text: rawEntryLine(e),
				};
			});
		})(),
	};
}

/** 从磁盘读取（带护栏），供工具层与快照基座使用。 */
export function readSessionReading(sessionFile: string, branchLeaf?: string): SessionReading {
	const content = readFileSync(sessionFile, "utf8");
	return loadReading(content, branchLeaf);
}

/** 快照基座用：活动路径轮次数（不含本进程增量）。 */
export function countActiveTurnsFile(sessionFile: string): number {
	try {
		return countPathTurns(
			parseSessionEntries(readFileSync(sessionFile, "utf8")).filter((e): e is SessionEntry => e.type !== "session"),
		);
	} catch {
		return 0; // 文件尚不存在（新会话）等情况：基座 0，诚实降级
	}
}

/** handoff 检查点用（history-step 单⑫）：活动路径步数（assistant message 条目数）。 */
export function countActiveStepsFile(sessionFile: string): number {
	try {
		return parseSessionEntries(readFileSync(sessionFile, "utf8")).filter(
			(e): e is SessionEntry => e.type !== "session" && e.type === "message" && (e as { message?: { role?: string } }).message?.role === "assistant",
		).length;
	} catch {
		return 0;
	}
}

// ---- 渲染 ----

/**
 * 用户注入形态判定（回合边界分隔行用）：按前缀区分类别。
 */
function userInjectionKind(text: string): string {
	if (text.startsWith("[reply from user ")) return "用户消息";
	if (text.startsWith("[steer from dispatcher]")) return "steer";
	if (text.startsWith("[downlink from dispatcher")) return "downlink";
	if (text.startsWith("[handoff from dispatcher]")) return "handoff";
	if (text.startsWith("[routed-in")) return "投递";
	return "用户消息";
}

function renderTurn(turn: TurnRecord, view: HistoryView): string {
	const lines: string[] = [];
	for (const m of turn.messages) {
		const body = m.role === "toolResult" ? clipMessage(clipToolResult(m.text, m.entryId)) : clipMessage(m.text);
		const at = m.at ? ` · ${fmtLocalTime(m.at)}` : "";
		const tag = (m.role === "assistant" || m.role === "toolResult") && m.step != null ? `[T${turn.turn}·S${m.step}] ` : `[T${turn.turn}] `;
		if (m.role === "user") {
			lines.push(`${tag}用户:${at}`);
			lines.push(body);
		} else if (m.role === "assistant") {
			if (body) {
				lines.push(`${tag}助手:${at}`);
				lines.push(body);
			}
			else if (m.errorMessage) lines.push(`${tag}助手（错误回合）：${clipMessage(m.errorMessage)}${m.at ? ` · ${fmtLocalTime(m.at)}` : ""}`);
			if (view === "full" && m.toolCalls?.length) {
				for (const c of m.toolCalls) lines.push(`  ⚙ ${c.name}(${c.args})`);
			}
		} else if (m.role === "toolResult") {
			if (view === "full") {
				lines.push(`  ↳ ${m.toolName ?? "tool"}${m.isError ? " [错误]" : ""}: ${body.split("\n")[0].slice(0, 200)}`);
				if (body.includes("toolResult 截断")) lines.push(...body.split("\n").slice(1).map((l) => `  ↳ ${l}`));
			}
		} else if (m.role === "compaction") {
			lines.push(`${tag}（压缩摘要，非对话原文）:`);
			lines.push(body);
		}
	}
	return lines.join("\n");
}

export interface RenderResult {
	text: string;
	/** 全局预算下被省略的轮次区间（含两端） */
	droppedRange: [number, number] | null;
	truncated: boolean;
}

export function renderHistory(reading: SessionReading, opts: HistoryOptions): RenderResult {
	const { view } = opts;
	const head: string[] = [];
	// entryId 寻址（2026-11-22 拍板）：按条目 ID 定位起点，免疫压缩轮号重排。
	// raw 视图 `[#id]` 前缀直接可拷。压缩点之前的条目在重建上下文里已被归档，
	// 只有 raw 视图可见；压缩点之后 messages/full 照常回放。
	let entryFrom: number | undefined;
	let entryPreCompaction = false;
	if (opts.entryId) {
		const want = opts.entryId.startsWith("#") ? opts.entryId.slice(1) : opts.entryId;
		const idx = reading.rawEntries.findIndex((e) => e.id === want);
		const archIdx = reading.archivedEntries.findIndex((e) => e.id === want);
		if (idx < 0 && archIdx < 0 && reading.compaction?.id !== want) {
			return {
				text: `Error: entryId "${opts.entryId}" 在活动路径上不存在（可能属于别的分支或拼写有误；raw 视图逐条列出可用 id）`,
				droppedRange: null,
				truncated: false,
			};
		}
		const compIdx = reading.rawEntries.findIndex((e) => e.type === "compaction");
		entryPreCompaction =
			(compIdx >= 0 && idx < compIdx) ||
			// 压缩点本身与归档段条目不在重建上下文里（rawEntries 首个即压缩点或其后）
			reading.archivedEntries.some((e) => e.id === want) ||
			reading.compaction?.id === want;
		entryFrom = reading.rawEntries[idx]?.step;
	}
	if (reading.branches.length > 1) {
		const note = reading.branches
			.filter((b) => !b.isCurrent)
			.map((b) => {
				const fork = b.forkTurn ? `自第 ${b.forkTurn} 轮分出` : "独立分支";
				return `${fork}，${b.turnCount} 回合 · ${b.stepCount} 步`;
			})
			.join("；");
		head.push(`本会话另有 ${reading.branches.length - 1} 条分支：${note}（view: "tree" 枚举）`);
	}

	if (view === "tree") {
		const lines = [...head, "分支地图："];
		for (const b of reading.branches) {
			const snippet = clipMessage(b.lastText).split("\n").slice(-1)[0]?.slice(0, 120) ?? "";
			lines.push(
				`  @${b.leafId}${b.isCurrent ? "（当前）" : ""} ${b.turnCount} 回合 · ${b.stepCount} 步 · ${snippet}`,
			);
		}
		return { text: lines.join("\n"), droppedRange: null, truncated: false };
	}

	// entryId 命中压缩归档段：只 raw 视图直达（归档条目已不在重建上下文，messages/full 无法回放）
	if (entryPreCompaction) {
		if (view !== "raw") {
			return {
				text: `Error: entryId "${opts.entryId}" 位于压缩归档段（该条目已被摘要，不在现行上下文重建里）。用 view="raw" + entryId 可直达归档原文；压缩点之后的内容用 messages/full。`,
				droppedRange: null,
				truncated: false,
			};
		}
		// 归档段 raw 直达：从该条目到压缩点为止
		const want = opts.entryId!.startsWith("#") ? opts.entryId!.slice(1) : opts.entryId!;
		const all = [...reading.archivedEntries, ...reading.rawEntries];
		const startIdx = all.findIndex((e) => e.id === want);
		const endIdx = all.findIndex((e) => e.type === "compaction");
		let sel = all.slice(startIdx, endIdx + 1);
		const lines: string[] = [`（entryId=${opts.entryId} 命中压缩归档段：以下为该条目到压缩点的归档原文）`];
		if (opts.q) {
			const needle = opts.q.toLowerCase();
			sel = sel.filter((e) => `${e.type} ${e.text}`.toLowerCase().includes(needle));
		}
		let blocks = sel.map((e) => `[#${e.id}] t${e.turn} ${fmtLocalTime(e.timestamp)} ${e.type} · ${e.text}`);
		while (
			blocks.length > 1 &&
			(blocks.reduce((n, b) => n + b.split("\n").length, 0) > BUDGET.totalLines ||
				Buffer.byteLength(blocks.join("\n"), "utf8") > BUDGET.totalBytes)
		) {
			blocks.shift();
		}
		lines.push(...blocks);
		return { text: lines.join("\n"), droppedRange: null, truncated: false };
	}

	if (view === "raw") {
		// 补录二十九 + history-step 单：逐条目视图——compaction 等事件条目显影，
		// custom/custom_message 默认隐藏（rawCustom=true 才显示，不占步号）。
		// step 窗口（fromStep/toStep，inclusive，1-based）为唯一坐标；回合只作标签。
		const all = (opts.rawCustom ? reading.rawEntries : reading.rawEntries.filter((e) => e.type !== "custom" && e.type !== "custom_message"));
		const fromS = Math.max(0, opts.fromStep ?? entryFrom ?? 0);
		const maxStep = all.length ? all[all.length - 1].step : 0;
		const toS = opts.toStep ?? Math.max(maxStep, fromS);
		let sel = all.filter((e) => e.step >= fromS && e.step <= toS);
		const lines: string[] = [];
		let truncatedRaw = false;
		let droppedRaw: [number, number] | null = null;
		if (opts.q) {
			const needle = opts.q.toLowerCase();
			const before = sel.length;
			// history-step 单④：q 只保留命中条目（不再整回合返回），命中条目步号在行内回带。
			sel = sel.filter((e) => `${e.type} ${e.text}`.toLowerCase().includes(needle));
			lines.push(`（q="${opts.q}"：${before} 条中命中 ${sel.length} 条）`);
		}
		if (opts.tail != null && sel.length > opts.tail) {
			droppedRaw = [sel[0].step, sel[sel.length - opts.tail].step - 1];
			sel = sel.slice(-opts.tail);
		}
		let blocks = sel.map((e) => `[#${e.id}] [T${e.turn}·S${e.step}] ${fmtLocalTime(e.timestamp)} ${e.type} · ${e.text}`);
		// 总量硬上限（history-step 单⑧）：条目 + 字节双限，超限丢最老条目并标注分页游标。
		let hardCut = false;
		while (
			blocks.length > 1 &&
			(blocks.reduce((n, b) => n + b.split("\n").length, 0) > BUDGET.totalLines ||
				Buffer.byteLength(blocks.join("\n"), "utf8") > BUDGET.totalBytes ||
				blocks.length > historyMaxEntries())
		) {
			blocks.shift();
			truncatedRaw = true;
			hardCut = true;
		}
		const outRaw = [...lines, ...blocks];
		if (hardCut) {
			outRaw.push(`（截断于 S${blocks.length ? sel[0].step : fromS}：超上限 ${historyMaxEntries()} 条/${Math.round(historyMaxBytes() / 1024)}KB——共 ${maxStep} 步，用 fromStep/toStep 分页取余段）`);
		}
		outRaw.push(`— raw 共 ${all.length} 条（显示 ${blocks.length} 条；步窗 ${fromS}–${toS}；共 ${reading.totalSteps} 步${reading.totalRounds !== reading.totalSteps ? ` · ${reading.totalRounds} 回合` : ""}；下次 fromStep=${reading.totalSteps + 1}）`);
		return { text: outRaw.join("\n"), droppedRange: droppedRaw, truncated: truncatedRaw };
	}

	if (reading.turns.length === 0) {
		return { text: [...head, "（会话尚无轮次记录）"].join("\n"), droppedRange: null, truncated: false };
	}

	if (view === "summary") {
		// 结论级：最后一条 assistant 文本；错误回合兜底（补录四④）：无正文但带
		// 错误原文时直显原文，而非空白——错误从「埋在文件里等考古」变状态牌可见。
		// 单 B #5：summary 支持 q 过滤（只取命中轮的末条 assistant 回复）。
		const needle = opts.q?.toLowerCase();
		const hit = (t: TurnRecord): boolean =>
			!needle ||
			t.messages.some((m) => {
				const corpus = [m.text, m.toolName ?? ""];
				for (const c of m.toolCalls ?? []) corpus.push(c.name, c.args);
				return corpus.join("\n").toLowerCase().includes(needle);
			});
		let last: string | null = null;
		for (let t = reading.turns.length - 1; t >= 0 && last === null; t--) {
			if (!hit(reading.turns[t])) continue;
			for (const m of reading.turns[t].messages) {
				if (m.role !== "assistant") continue;
				if (m.text.trim()) last = `第 ${reading.turns[t].turn} 轮：\n${clipMessage(m.text)}`;
				else if (m.errorMessage) last = `第 ${reading.turns[t].turn} 轮（错误回合，无正文）：\n${clipMessage(m.errorMessage)}${m.at ? ` · 起于 ${fmtLocalTime(m.at)}` : ""}`;
			}
		}
		const qNote = needle ? `；q="${opts.q}"（命中轮的末条回复，无命中为空）` : "";
		return {
			text: [...head, last ?? (needle ? `（q="${opts.q}"：无命中轮）` : "（尚无 assistant 回复）"), `— 当前共 ${reading.totalRounds} 轮（branchLeaf=${reading.branchLeaf ?? "?"}${qNote}）`].join("\n"),
			droppedRange: null,
			truncated: last !== null && last.length > BUDGET.message,
		};
	}

	// messages / full（history-step 单）：步号窗（fromStep/toStep，inclusive）→
	// q 条目化 → tail（按条目）→ 回合边界分隔 → 总量硬上限 → 丢最老块并标注。
	const turnsFiltered = reading.turns;
	const from = Math.max(1, opts.fromStep ?? entryFrom ?? 1);
	const to = Math.min(reading.totalSteps, opts.toStep ?? reading.totalSteps);
	type Item = { kind: "turnStart"; turn: number; firstText: string } | { kind: "msg"; turn: number; msg: TurnMessage };
	let items: Item[] = [];
	for (const t of turnsFiltered) {
		if (t.messages.length && t.messages[0].role === "user") {
			items.push({ kind: "turnStart", turn: t.turn, firstText: t.messages[0].text });
		}
		for (const m of t.messages) items.push({ kind: "msg", turn: t.turn, msg: m });
	}
	// 步窗过滤：assistant/toolResult 按 step 归属；user 与回合头不受窗过滤（保留上下文）。
	items = items.filter((it) =>
		it.kind === "turnStart" ||
		it.msg.role !== "assistant" && it.msg.role !== "toolResult" ||
		(it.msg.step != null && it.msg.step >= from && it.msg.step <= to),
	);
	let droppedRange: [number, number] | null = null;
	// 空窗压缩感知报错：步号窗落在范围外 → 指向 q/entryId 直达。
	const inWindow = reading.turns.some((t) => t.messages.some((m) => m.role === "assistant" && m.step != null && m.step >= from && m.step <= to));
	if (!inWindow && reading.totalSteps > 0) {
		const comp = reading.compaction;
		const staleNote = comp
			? `当前会话有压缩点（#${comp.id}，tokensBefore=${comp.tokensBefore ?? "?"}）：压缩前历史不可达（仅存于压缩摘要）。`
			: "";
		return {
			text: [
				...head,
				`（步 ${from}–${to} 无 assistant 消息；当前共 ${reading.totalSteps} 步）${staleNote ? "\n" + staleNote : ""}`,
				'建议：用 view="raw" + q 过滤定位目标后拿 entryId 直达（entryId 免疫坐标重排），或用 tail 取最新条目。',
			].filter(Boolean).join("\n"),
			droppedRange: null,
			truncated: false,
		};
	}
	let matchNote: string | null = null;
	if (opts.from === "user") {
		const before = items.length;
		// 命中回合的回合头（含直通回复原文）+ 命中回合内的非 user 条目（tab 回复成对）。
		const keptTurns = new Set(items.filter((it) => it.kind === "turnStart" && it.firstText.startsWith(HISTORY_USER_PREFIX)).map((it) => it.turn));
		items = items.filter((it) =>
			it.kind === "turnStart" && keptTurns.has(it.turn) ||
			it.kind === "msg" && keptTurns.has(it.turn) && it.msg.role !== "user",
		);
		matchNote = `（from=user：命中含用户直通回复的回合，保留其后 tab 回复成对）`;
		if (!items.some((it) => it.kind === "turnStart")) {
			return {
				text: [...head, "（无用户直通回复；用户↔tab 对话可能走的是管家转述）"].join("\n"),
				droppedRange: null,
				truncated: false,
			};
		}
	}
	if (opts.q) {
		const needle = opts.q.toLowerCase();
		const before = items.length;
		// history-step 单④：q 条目化——只保留命中条目（assistant 块整块保留：
		// 其文本/toolCalls 命中即整条 assistant 消息 + 归属 toolResult），不再整回合返回。
		const hitMsg = (m: TurnMessage) => {
			const corpus = [m.text, m.toolName ?? ""];
			for (const c of m.toolCalls ?? []) corpus.push(c.name, c.args);
			return corpus.join("\n").toLowerCase().includes(needle);
		};
		items = items.filter((it) =>
			it.kind === "turnStart" ? false : hitMsg(it.msg),
		);
		matchNote = `（q="${opts.q}"：${before} 条中命中 ${items.length} 条${before > 30 && opts.fromStep == null ? `；命中偏多，建议加 fromStep 收窄或用 tail` : ""}）`;
		if (items.length === 0) {
			return {
				text: [...head, matchNote, "（无命中；可放宽范围或换关键词）"].join("\n"),
				droppedRange: null,
				truncated: false,
			};
		}
	}
	if (opts.tail != null && items.length > opts.tail) {
		items = items.slice(-opts.tail);
	}
	// 渲染：回合边界分隔行（history-step 单⑤）+ [T回合·S步] 标签。
	const blocks: { text: string; step: number }[] = [];
	let lastTurnRendered = -1;
	for (const it of items) {
		if (it.kind === "turnStart") {
			if (it.turn !== lastTurnRendered) {
				blocks.push({ text: `── 回合 ${it.turn} · ${userInjectionKind(it.firstText)} ──\n[T${it.turn}] 用户: ${clipMessage(it.firstText).split("\n")[0].slice(0, 200)}`, step: 0 });
				lastTurnRendered = it.turn;
			}
			continue;
		}
		const rendered = renderTurn({ turn: it.turn, messages: [it.msg] }, view);
		if (it.msg.role === "toolResult" && view !== "full") continue;
		if (!rendered.trim()) continue;
		blocks.push({ text: rendered, step: it.msg.step ?? 0 });
	}
	let truncated = false;
	// 总量硬上限（history-step 单⑧）：条目 + 字节双限，超限丢最老块并标注分页游标。
	const measure = (bs: { text: string }[]) => {
		const joined = bs.map((b) => b.text).join("\n");
		return { lines: bs.reduce((n, b) => n + b.text.split("\n").length, 0), bytes: Buffer.byteLength(joined, "utf8") };
	};
	while (
		blocks.length > 1 &&
		(measure(blocks).lines > BUDGET.totalLines ||
			measure(blocks).bytes > historyMaxBytes() ||
			blocks.length > historyMaxEntries())
	) {
		const dropped = blocks.shift()!;
		if (dropped.step > 0) droppedRange = droppedRange ? [droppedRange[0], dropped.step] : [dropped.step, dropped.step];
		truncated = true;
	}
	const out = [...head];
	// 头部：总步数 + 步游标（history-step 单②）。
	out.push(`— 当前共 ${reading.totalSteps} 步 · ${reading.totalRounds} 回合（branchLeaf=${reading.branchLeaf ?? "?"}）；增量游标：下次 fromStep=${reading.totalSteps + 1} 携带本 branchLeaf`);
	if (matchNote) out.push(matchNote);
	if (droppedRange) {
		// 单 B #7：体积省略透明化——附原因与绕行建议（step 分页）。
		out.push(`（步 ${droppedRange[0]}–${droppedRange[1]} 及更早内容因总量上限省略——结果超 ${historyMaxEntries()} 条/${Math.round(historyMaxBytes() / 1024)}KB 上限，最老块先丢${reading.compaction ? "；压缩前历史不可达（仅存于压缩摘要）" : ""}；绕行：用 fromStep/toStep 分页，或 view="raw" + entryId 直达目标条目）`);
	}
	out.push(...blocks.map((b) => b.text));
	// 单 B #12：liveness 元信号——末条 entry 时间 + 文件仍在增长提示（排障判活用）。
	if (reading.lastEntryAt) {
		out.push(`— 末条 entry：${fmtLocalTime(reading.lastEntryAt)}（本地时区；若远晚于当前时间，文件可能已停增——tab 或已退/挂死）`);
	}
	return { text: out.join("\n"), droppedRange, truncated };
}
