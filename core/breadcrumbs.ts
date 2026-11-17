/**
 * Breadcrumb bookkeeping (DESIGN-v2.md §4, §6).
 *
 * Breadcrumbs are CustomEntry records that do NOT participate in LLM context.
 * They are for the extension only: the model never reads them — return
 * semantics (when, what to report) come from the dispatch contract in
 * context; return mechanics (where the report goes) are resolved here.
 *
 * Two markers per dispatch:
 * - leave marker in the dispatching session: to = {cwd, file?}
 * - enter marker in the tab session:         from = {cwd, sessionId, file}
 *
 * The enter marker is the identity truth for returns: it survives window
 * renames and pi restarts, and routes the mailbox report back to origin.
 */

export const BREADCRUMB_ENTER = "project-switch-enter";
export const BREADCRUMB_LEAVE = "project-switch-leave";
/** P1 1.2：路由边面包屑（route 原语）——记一条路由的 源/经/达，回切逆向解析依据。 */
export const BREADCRUMB_ROUTE = "project-switch-route";
/** P1 1.4：跑题回合立即清标记——本回合内容已上交大管家，压缩时跳过（§7）。 */
export const BREADCRUMB_ROUTE_CLEAR = "project-switch-route-clear";

export interface BreadcrumbRef {
	cwd: string;
	/** Session file of the other side of the dispatch. */
	file?: string;
	sessionId?: string;
}

export interface EnterMarker {
	from: BreadcrumbRef;
	at: string;
}

export interface LeaveMarker {
	to: BreadcrumbRef;
	at: string;
	reason?: string;
}

/** 路由边（DESIGN-STEWARDS §3/§6）：源 = 用户原话所在会话；经 = 执行路由动作
 *  的会话（管家间链式时 ≠ 源）；达 = 目标会话。直路由时 via === source。 */
export interface RouteMarker {
	source: BreadcrumbRef;
	via: BreadcrumbRef;
	target: BreadcrumbRef;
	at: string;
}

/** 立即清标记（§7 PM 侧）：本回合的用户原话与（可选）本地回复要点；
 *  压缩钩子据此跳过该块，session append-only 不删条目。 */
export interface RouteClearMarker {
	at: string;
	userText: string;
	assistantText?: string;
	target?: string;
}

/** Minimal structural view of a session entry (decoupled from pi types). */
export interface EntryLike {
	type: string;
	customType?: string;
	data?: unknown;
}

export function findLastEnter(entries: EntryLike[]): EnterMarker | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.type === "custom" && e.customType === BREADCRUMB_ENTER) {
			return (e.data as EnterMarker) ?? null;
		}
	}
	return null;
}

export function findLastLeave(entries: EntryLike[]): LeaveMarker | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.type === "custom" && e.customType === BREADCRUMB_LEAVE) {
			return (e.data as LeaveMarker) ?? null;
		}
	}
	return null;
}

export function writeEnter(
	sm: { appendCustomEntry: (type: string, data?: unknown) => unknown },
	from: BreadcrumbRef,
): void {
	const marker: EnterMarker = { from, at: new Date().toISOString() };
	sm.appendCustomEntry(BREADCRUMB_ENTER, marker);
}

export function writeLeave(
	sm: { appendCustomEntry: (type: string, data?: unknown) => unknown },
	to: BreadcrumbRef,
	reason?: string,
): void {
	const marker: LeaveMarker = {
		to,
		at: new Date().toISOString(),
		...(reason ? { reason } : {}),
	};
	sm.appendCustomEntry(BREADCRUMB_LEAVE, marker);
}

export function findLastRoute(entries: EntryLike[]): RouteMarker | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.type === "custom" && e.customType === BREADCRUMB_ROUTE) {
			return (e.data as RouteMarker) ?? null;
		}
	}
	return null;
}

export function writeRoute(
	sm: { appendCustomEntry: (type: string, data?: unknown) => unknown },
	marker: Omit<RouteMarker, "at">,
): void {
	sm.appendCustomEntry(BREADCRUMB_ROUTE, { ...marker, at: new Date().toISOString() });
}

/**
 * 入站标记（DESIGN-STEWARDS §3）：机械拼装、可 grep——目标会话靠它区分
 * 「用户当面说的」与「路由进来的」。形如 `[routed-in·2026-11-15T…·steward]`。
 */
export function buildRouteInMarker(sourceLabel: string, at = new Date().toISOString()): string {
	return `[routed-in·${at}·${sourceLabel}]`;
}

const ROUTE_IN_RE = /\[routed-in·[^·]+·[^·]+\]/;

export function isRouteInMarker(text: string | undefined): boolean {
	return typeof text === "string" && ROUTE_IN_RE.test(text);
}

/**
 * 回切逆向解析（§3「回刚才那个」）：从最新往回扫路由边，找第一条「达 = self」
 * 的边，返回回切目标会话指针（管家间链式 = 经手方；直路由 = 源）。
 * 无可达边返回 null（指代无机械依据，由章程反问）。
 */
export function resolveRouteBack(
	entries: EntryLike[],
	self: { sessionId?: string; cwd?: string },
): BreadcrumbRef | null {
	const selfMatches = (ref: BreadcrumbRef | undefined): boolean => {
		if (!ref) return false;
		if (self.sessionId && ref.sessionId) return ref.sessionId === self.sessionId;
		if (self.cwd && ref.cwd) return ref.cwd === self.cwd;
		return false;
	};
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.type !== "custom" || e.customType !== BREADCRUMB_ROUTE) continue;
		const m = e.data as RouteMarker | undefined;
		if (!m || !selfMatches(m.target)) continue;
		// 经手方即回切目标；直路由（经===源）退回源——同一会话字段不重复区分
		return m.via.sessionId || m.via.cwd ? m.via : m.source;
	}
	return null;
}

/** 收集会话里全部立即清标记的匹配文本（用户原话 + 本地回复要点）。 */
export function collectRouteClearTexts(entries: EntryLike[]): {
	userTexts: string[];
	assistantTexts: string[];
} {
	const userTexts: string[] = [];
	const assistantTexts: string[] = [];
	for (const e of entries) {
		if (e.type !== "custom" || e.customType !== BREADCRUMB_ROUTE_CLEAR) continue;
		const m = e.data as RouteClearMarker | undefined;
		if (!m) continue;
		if (m.userText) userTexts.push(m.userText);
		if (m.assistantText) assistantTexts.push(m.assistantText);
	}
	return { userTexts, assistantTexts };
}

/** LLM 消息的纯文本投影（content 为 string 或 {type:"text",text} 数组）。 */
export function messageText(msg: unknown): string {
	const m = msg as { role?: string; content?: unknown } | undefined;
	if (!m) return "";
	const c = m.content;
	if (typeof c === "string") return c;
	if (Array.isArray(c)) {
		return c
			.map((p) => (p && typeof p === "object" && (p as { type?: string }).type === "text" ? String((p as { text?: unknown }).text ?? "") : ""))
			.join("");
	}
	return "";
}

/**
 * 压缩钩子核心（P1 1.4，§7 PM 侧立即清；纯函数可单测）：把命中已标记 span
 * 的消息（含用户原话或本地回复要点者，保守用包含匹配——标记文本由路由工具
 * 机械记录，非启发式）替换为一条面包屑占位（保留「此回合存在且已上交」的
 * 摘要线索）。未命中消息一律原样（阴性：其余压缩行为不碰）。占位至多一条。
 */
export function applyRouteClear(
	messages: unknown[],
	texts: { userTexts: string[]; assistantTexts: string[] },
	placeholder: string,
): { messages: unknown[]; removed: number } {
	if (texts.userTexts.length === 0 && texts.assistantTexts.length === 0) {
		return { messages, removed: 0 };
	}
	const out: unknown[] = [];
	let removed = 0;
	let placeholderInserted = false;
	for (const m of messages) {
		const t = messageText(m);
		const hit =
			t.length > 0 &&
			(texts.userTexts.some((u) => u.length > 0 && t.includes(u)) ||
				texts.assistantTexts.some((a) => a.length > 0 && t.includes(a)));
		if (!hit) {
			out.push(m);
			continue;
		}
		removed++;
		if (!placeholderInserted) {
			placeholderInserted = true;
			out.push({ role: "user", content: placeholder });
		}
	}
	return { messages: out, removed };
}

/**
 * 上交正文（§7 出处标记格式）：`[经X-管家上交·时间] 用户："…" X-管家："…"`。
 * 机械拼装、可 grep——归因存活于大管家侧压缩摘要，不会变成大管家原话。
 */
export function buildRouteHandoverText(
	pmLabel: string,
	at: string,
	userText: string,
	replyText: string,
): string {
	return `[经${pmLabel}-管家上交·${at}] 用户："${userText}" ${pmLabel}-管家："${replyText}"`;
}

export const ROUTE_HANDOVER_RE = /\[经[^·\]]+-管家上交·[^·\]]+\]/;

export function isRouteHandoverText(text: string | undefined): boolean {
	return typeof text === "string" && ROUTE_HANDOVER_RE.test(text);
}

/**
 * P1 1.4 大管家定位选型（设计 §7 未定义处，机械选型）：路由链回溯——发起方
 * 会话文件里的 enter 面包屑 `from` 即大管家指针（1.1 起 origin 侧首录，1.3
 * 自动供给的会话也必带：供给本身就是一次 dispatch）。无 enter（steward 自身 /
 * 手工 reopen 的会话）→ null = 不上交（大管家侧本就留自己路由回合，§7 两级
 * 策略自洽）。1.5 复用为镜头判定（无 enter + 无派遣标记 = origin 席位）。
 */
export function resolveStewardRef(entries: EntryLike[]): BreadcrumbRef | null {
	const enter = findLastEnter(entries);
	if (!enter?.from) return null;
	return enter.from;
}
