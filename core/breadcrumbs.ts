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
 * P1 1.4 大管家定位选型（设计 §7 未定义处，机械选型）：路由链回溯——发起方
 * 会话文件里的 enter 面包屑 `from` 即大管家指针（1.1 起 origin 侧首录，1.3
 * 自动供给的会话也必带：供给本身就是一次 dispatch）。无 enter（steward 自身 /
 * 手工 reopen 的会话）→ null = 不上交（大管家侧本就留自己路由回合，§7 两级
 * 策略自洽）。1.5 复用为镜头判定（无 enter + 无派遣标记 = origin 角色）。
 */
export function resolveStewardRef(entries: EntryLike[]): BreadcrumbRef | null {
	const enter = findLastEnter(entries);
	if (!enter?.from) return null;
	return enter.from;
}
