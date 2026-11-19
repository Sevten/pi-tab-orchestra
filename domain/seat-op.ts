/**
 * seat-op — 席位声明/修复的核心变更路径（/seat 命令与 tab_seat 工具共用）。
 *
 * 用户拍板（2026-11-19，tab_seat 工具单）：agent 侧获得与人侧 /seat 同套语义的
 * 席操作工具；实现上把 /seat handler 的「变更」段抽成本模块共享函数，命令与
 * 工具各包一层 UI（notifyQuiet / textResult），不造第二份实现。
 *
 * 护栏全套照搬 /seat（优先级链 = 显式席 > 钉座 > 启发式，见 domain/ownership.ts）：
 *  1. action 只收 pm | worker | clear；
 *  2. 非纳管窗拒改；/detach 排除窗拒改（不在纳管面 = 无席位可改）；
 *  3. 本席不可自改（tmux.currentWindowId 比对——改自家席位是自我拔插）；
 *  4. 目标钉 pm 时同项目已有他活 PM → 提示不硬拒（显式席 last-write-wins）；
 *  5. registry.patch 失败如实报错；
 *  6. 每次改动 emitEvent system(seat-set) 留痕，by 由调用方署名
 *     （人侧 "user:/seat"，agent 侧 "agent:tab_seat"）。
 */
import { emitEvent } from "../core/events.ts";
import { seatSetPatch, resolveSeat, type TabRecord } from "./ownership.ts";

export type SeatAction = "pm" | "worker" | "clear";
export const SEAT_ACTIONS: readonly SeatAction[] = ["pm", "worker", "clear"];

export function isSeatAction(a: string): a is SeatAction {
	return (SEAT_ACTIONS as readonly string[]).includes(a);
}

/** /seat 传统：窗口 id 可省略 @ 前缀。 */
export function normalizeSeatWindowId(raw: string): string {
	return raw.startsWith("@") ? raw : `@${raw}`;
}

export type SeatOpLevel = "info" | "warning" | "error";

export interface SeatChangeOutcome {
	ok: boolean;
	level: SeatOpLevel;
	message: string;
}

/** seat-op 的场地依赖（tmux/registry/排除清单），由调用方注入，纯逻辑可测。 */
export interface SeatOpDeps {
	/** 纳管面权威 TabRecord 列表（调用方先对 tmux 活窗做 registry.reconcile）。 */
	listTabs(): TabRecord[];
	/** registry.patch（写显式席/摘显式席）。 */
	patch(windowId: string, patch: Partial<TabRecord>): TabRecord | undefined;
	/** 本进程所在 tmux 窗口 id（自改护栏比对用）。 */
	currentWindowId(): Promise<string | undefined>;
	/** 该窗是否在 /detach 排除清单内。 */
	excluded(windowId: string): boolean;
	readText(f: string): string;
}

/**
 * 变更一个 tab 的显式席。windowId 已由调用方（或本函数内部 normalize）规整；
 * by 是留痕署名。返回统一形状的处置结果，UI 层按 level 呈现。
 */
export async function setTabSeat(
	deps: SeatOpDeps,
	windowIdRaw: string,
	action: SeatAction,
	by: string,
): Promise<SeatChangeOutcome> {
	const windowId = normalizeSeatWindowId(windowIdRaw);
	const tabs = deps.listTabs();
	const record = tabs.find((t) => t.windowId === windowId);
	if (!record) {
		return {
			ok: false,
			level: "error",
			message: `Error: window ${windowId} is not a managed tab — see /seat (no argument) or tab_board for the list.`,
		};
	}
	if (deps.excluded(windowId)) {
		return {
			ok: false,
			level: "error",
			message: `Error: window ${windowId} is excluded from management (/detach) — re-adopt with /attach ${windowId} before setting its seat.`,
		};
	}
	if (!isSeatAction(action)) {
		return {
			ok: false,
			level: "error",
			message: `Error: seat action takes pm | worker | clear (got "${action}").`,
		};
	}
	// 本席不可自改席（改自家席位是自我拔插，避免自指翻转；用 /tabs 切过去后由对方席面管）
	const selfId = await deps.currentWindowId();
	if (selfId && selfId === windowId) {
		return {
			ok: false,
			level: "error",
			message: "Error: cannot change this session's own seat (seat ops target other tabs only).",
		};
	}
	// 同项目唯一 pm 落点保护：把目标钉成 pm 时，若该项目已有另一活 pm（显式/钉座），
	// 提示而不硬拒（显式席是操作者意志，last-write-wins；但事前可见）。
	const notes: string[] = [];
	if (action === "pm") {
		const others = tabs.filter(
			(t) =>
				t.windowId !== windowId &&
				t.project.replace(/\/+$/, "") === record.project.replace(/\/+$/, "") &&
				resolveSeat(t, deps.readText).seat === "pm" &&
				!t.releasedAt,
		);
		if (others.length > 0) {
			notes.push(
				`note: project ${record.project} already has live PM-seat tab(s): ${others.map((t) => `${t.label} (${t.windowId})`).join(", ")} — one project holds one PM seat; consider clearing ${others[0]!.windowId} first.`,
			);
		}
	}
	const patch = seatSetPatch(action);
	const next = deps.patch(windowId, patch);
	if (!next) {
		return {
			ok: false,
			level: "error",
			message: `Error: window ${windowId} vanished between listing and patching — try again.`,
		};
	}
	const before = resolveSeat(record, deps.readText);
	const after = resolveSeat(next, deps.readText);
	emitEvent({
		type: "system",
		subtype: "seat-set",
		tab: record.label,
		...(record.project ? { project: record.project } : {}),
		...(record.sessionId ? { sessionId: record.sessionId } : {}),
		windowId,
		action,
		from: { seat: before.seat, source: before.source },
		to: after,
		by,
	});
	return {
		ok: true,
		level: notes.length > 0 ? "warning" : "info",
		message:
			`seat ${action === "clear" ? "cleared" : `set to ${action}`} for ${record.label} (${windowId}): ${before.seat}（${before.source}） → ${after.seat}（${after.source}）. History: system(seat-set) events, last-write-wins.` +
			(notes.length > 0 ? `\n${notes.join("\n")}` : ""),
	};
}
