/**
 * manage-scope — 纳管范围的判定与切换（补录四十七，2026-11-18 默认全纳管）。
 *
 * 本模块集中回答「这个窗口能不能被管」和「怎么改这个答案」，全部纯函数
 * （tmux/registry/事件注入，便于单测与复用）：
 *
 * - `resolveManageScope`：工具面（message/steer/abort/history/close）共用的单一判定。
 *   registry 行（派遣/手动/attached/auto-adopted）→ managed；
 *   未入册但在排除清单 → excluded（旧只读形态，明确可归因）；
 *   未入册且未排除、tmux 里跑着 pi → pending-adopt（下一拍自动认领；工具如实
 *   报「下拍纳管」而非「无权限」，不伪造成功）；
 *   非 pi 窗 → not-pi（永不在纳管范围，拍板语境是 pi 会话窗）。
 * - `buildDetachEvent` / `detachPlan`：/detach 的机械语义（从纳管面移除，不杀进程；
 *   写排除清单 → 后续 tick 不再自动认领）。**只对自动认领行生效**——派遣/手动行
 *   有自己的处置面（tab_close / /tabs），不拿 /detach 越权拆台账。
 * - `attachDecision`：/attach 翻转后的语义（已纳管 → 提示无需 attach；被排除 →
 *   重新纳管路径；其它 → 旧「认窗」路径）。
 *
 * 硬约束（不变）：本会话（$TMUX_PANE 窗口）永不自认领、不可被关闭——已由
 * `unmanagedPiWindows` 的 excludeWindowId 与 `decideClose` 的前台/自身判定守门。
 */

import type { WindowInfo } from "./tabs.ts";
import { ADOPT_TICK_MS } from "./adopt-auto.ts";
import type { TabRecord } from "../domain/registry.ts";
import { explainAdoptSkip, type AdoptSkipReason } from "./adopt-auto.ts";
import { tabRef } from "../domain/role.ts";

export type ManageScope =
	| { kind: "managed"; record: TabRecord; source: "dispatched" | "manual" | "attached" | "auto-adopted" }
	| { kind: "excluded"; windowId: string; reason: "detach-or-env" }
	| { kind: "pending-adopt"; window: WindowInfo }
	| { kind: "not-pi"; window: WindowInfo }
	| { kind: "self"; windowId: string }
	| { kind: "gone"; windowId: string };

export function sourceOf(record: TabRecord): "dispatched" | "manual" | "attached" | "auto-adopted" {
	if (record.type === "auto-adopted") return "auto-adopted";
	if (record.type === "attached") return "attached";
	if (record.manual) return "manual";
	return "dispatched";
}

/** 来源的人话标签（看板/命令输出共用，口径单一）。 */
export function sourceLabel(record: TabRecord): string {
	switch (sourceOf(record)) {
		case "auto-adopted":
			return "自动";
		case "attached":
			return "手动/attach";
		case "manual":
			return "手动";
		default:
			// origin-retire 单：派遣形态判据 = dispatched 哨兵。
			return record.dispatched ? "派遣" : "自有";
	}
}

export interface ManageScopeInput {
	alive: WindowInfo[];
	records: TabRecord[];
	selfWindowId?: string;
	excluded: Iterable<string>;
	enabled?: boolean;
}

export function resolveManageScope(input: ManageScopeInput, windowId: string): ManageScope {
	const rec = input.records.find((t) => t.windowId === windowId);
	if (rec) return { kind: "managed", record: rec, source: sourceOf(rec) };
	const win = input.alive.find((w) => w.windowId === windowId);
	if (!win || win.dead) return { kind: "gone", windowId };
	if (input.selfWindowId && windowId === input.selfWindowId) return { kind: "self", windowId };
	const reason: AdoptSkipReason | undefined = explainAdoptSkip(
		{
			alive: input.alive,
			managedWindowIds: input.records.map((t) => t.windowId),
			...(input.selfWindowId ? { selfWindowId: input.selfWindowId } : {}),
			excluded: input.excluded,
			...(input.enabled === undefined ? {} : { enabled: input.enabled }),
		},
		windowId,
	);
	if (reason === "excluded") return { kind: "excluded", windowId, reason: "detach-or-env" };
	if (reason === "not-pi" || reason === "self" || reason === "dead") {
		if (reason === "self") return { kind: "self", windowId };
		return { kind: "not-pi", window: win };
	}
	return { kind: "pending-adopt", window: win };
}

/** /detach 写的排除清单（stateRoot 下的 JSON；env 清单仍优先，二者取并集）。 */
export const UNMANAGED_FILE_NAME = "unmanaged-windows.json";

/** 排除清单文件内容的合并写法（纯）：保留已有条目，加入本次 windowId。 */
export function mergeUnmanagedFile(existing: unknown, windowId: string): { v: 1; windows: string[] } {
	const cur = Array.isArray((existing as { windows?: unknown })?.windows)
		? ((existing as { windows: unknown[] }).windows.filter((x) => typeof x === "string") as string[])
		: [];
	const windows = cur.includes(windowId) ? cur : [...cur, windowId];
	return { v: 1, windows };
}

/**
 * 工具面拒绝话术（单一来源）：pending-adopt 不说「无权限」（那是旧 P10 话术，
 * 已翻转），而是如实说「下一拍自动认领」；excluded 说清是用户显式排除。
 */
export function scopeRefusal(scope: ManageScope, tool: string): string {
	switch (scope.kind) {
		case "managed":
			return "";
		case "excluded":
			return (
				`Error: window ${scope.windowId} is excluded from management (user /detach or PI_PPS_UNMANAGED_WINDOWS). ` +
				`${tool} stays refused until the user re-adopts it with /attach ${scope.windowId}.`
			);
		case "pending-adopt":
			return (
				`Error: window ${scope.window.windowId} is not adopted yet — it is a pi window scheduled for automatic ` +
				`adoption (next adopt tick, within ~${Math.round(ADOPT_TICK_MS / 1000)} s). Retry shortly; nothing was sent.`
			);
		case "not-pi":
			return `Error: window ${scope.window.windowId} (${scope.window.currentCommand}) is not running pi — non-pi windows are outside the management scope.`;
		case "self":
			return `Error: window ${scope.windowId} is this session's own window — it cannot be managed from inside itself.`;
		case "gone":
			return `Error: window ${scope.windowId} does not exist (unknown or closed).`;
	}
}

/* ------------------------------------------------------------------ */
/* /detach 语义                                                        */
/* ------------------------------------------------------------------ */

export type DetachPlan =
	| { ok: true; record: TabRecord; killProcess: false; addToUnmanaged: true }
	| { ok: false; error: string };

/**
 * /detach 只对**自动认领行**生效（用户显式排除「你自动抓来的窗」）；
 * 派遣/手动/attached 行各有处置面（tab_close、/tabs close、attached 的 /tabs detach），
 * 不在这里越权拆台账。窗口本身不动（不杀进程）。
 */
export function detachPlan(records: TabRecord[], windowId: string): DetachPlan {
	const rec = records.find((t) => t.windowId === windowId);
	if (!rec) {
		return {
			ok: false,
			error:
				`window ${windowId} is not a managed tab — nothing to detach. See /tabs for all windows ` +
				`(or /attach ${windowId} to adopt it explicitly).`,
		};
	}
	if (rec.type !== "auto-adopted") {
		return {
			ok: false,
			error:
				`${tabRef(rec)} is ${sourceLabel(rec)}-managed — /detach only excludes auto-adopted windows. ` +
				`Use tab_close / /tabs to dispose of it, or leave it be.`,
		};
	}
	return { ok: true, record: rec, killProcess: false, addToUnmanaged: true };
}

/* ------------------------------------------------------------------ */
/* /attach 语义（翻转后）                                              */
/* ------------------------------------------------------------------ */

export type AttachDecision<W> =
	| { kind: "already-managed"; record: TabRecord }
	| { kind: "readopt"; windowId: string }
	| { kind: "adopt-pi-window"; window: W };

export function attachDecision<W extends WindowInfo>(
	records: TabRecord[],
	alive: W[],
	excluded: Iterable<string>,
	selfWindowId: string | undefined,
	windowId: string,
): AttachDecision<W> | { kind: "error"; error: string } {
	const rec = records.find((t) => t.windowId === windowId);
	if (rec) return { kind: "already-managed", record: rec };
	const win = alive.find((w) => w.windowId === windowId);
	if (!win) return { kind: "error", error: `no tmux window ${windowId} — list windows with /tabs.` };
	if (win.dead) return { kind: "error", error: `window ${windowId} is dead.` };
	if (windowId === selfWindowId) return { kind: "error", error: `window ${windowId} is this window — nothing to attach.` };
	if (win.currentCommand !== "pi" && win.currentCommand !== "node") {
		return {
			kind: "error",
			error: `window ${windowId} (${win.currentCommand}) is not running pi — /attach only manages pi sessions.`,
		};
	}
	const ex = new Set(excluded);
	if (ex.has(windowId)) return { kind: "readopt", windowId };
	return { kind: "adopt-pi-window", window: win };
}
