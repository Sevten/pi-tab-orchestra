/**
 * steer-visibility — 下行注入时机两态判定（2026-11-24 单①，纯函数）。
 *
 * 背景：tab_steer 对回合内 worker 的注入要等当前工具调用结束（pi.sendUserMessage
 * deliverAs:"steer" 的机械语义），此前回执「delivered into its current turn」单义
 * 乐观措辞导致 PM 误诊投递失败（adaptixc2 2026-11-24 实例）。
 *
 * 机械判据（零 LLM）：读收方状态快照（domain/snapshot.ts 自报面）——
 * - 快照缺 / 过期 → unknown（无从判定，诚实标注不分级）；
 * - 快照 fresh 且 currentTool 在场（tool_execution_start 记录、end 即清）→ queued
 *   （当前调用结束后注入）；
 * - 快照 fresh 且无 currentTool（回合内空闲）→ injected（即入当前回合）。
 */
import type { StatusSnapshot } from "../domain/snapshot.ts";

export type InjectionState = "injected" | "queued" | "unknown";

export interface InjectionVerdict {
	state: InjectionState;
	/** queued 时：当前在跑调用摘要（tool + startedAt） */
	currentTool?: { tool: string; startedAt: string };
}

/** 快照新鲜度阈值：lastEventAt 距今超过此值视为过期（tool_start/end 都会刷新）。 */
export const SNAPSHOT_FRESH_MS = 10_000;

/**
 * 两态判定（纯函数，单测直打）：
 * - snap 缺失 / lastEventAt 过期 / 不可解析 → unknown（不虚构分级）；
 * - currentTool?.startedAt 可解析且未过期 → queued（含在跑调用摘要）；
 * - 否则 → injected。
 */
export function classifyInjection(
	snap: StatusSnapshot | null | undefined,
	nowMs: number = Date.now(),
	freshMs: number = SNAPSHOT_FRESH_MS,
): InjectionVerdict {
	if (!snap || typeof snap.lastEventAt !== "string") return { state: "unknown" };
	const at = Date.parse(snap.lastEventAt);
	if (!Number.isFinite(at) || nowMs - at > freshMs) return { state: "unknown" };
	const ct = snap.currentTool;
	if (ct?.startedAt && Number.isFinite(Date.parse(ct.startedAt))) {
		return { state: "queued", currentTool: { tool: ct.tool, startedAt: ct.startedAt } };
	}
	return { state: "injected" };
}

/**
 * 回执文案（单①：去掉单义乐观形态，分级呈现；unknown 也如实说明）。
 * state 直接来自 classifyInjection——文案与判定同源，杜绝措辞与事实脱钩。
 */
export function steerReceiptText(
	label: string,
	verdict: InjectionVerdict,
	nowMs: number = Date.now(),
): string {
	switch (verdict.state) {
		case "injected":
			return `Steered ${label}: injected — the tab is idle within its turn, so the message enters its current turn immediately (marked [steer from dispatcher]).`;
		case "queued": {
			const started = verdict.currentTool ? Date.parse(verdict.currentTool.startedAt) : NaN;
			const mins = Number.isFinite(started) ? Math.max(1, Math.round((nowMs - started) / 60000)) : null;
			return (
				`Steered ${label}: queued — the tab is mid tool call` +
				(verdict.currentTool ? ` (${verdict.currentTool.tool}${mins ? `, running ~${mins} min` : ""})` : "") +
				`; the message will be injected when the current call ends. The tab will see the [steer from dispatcher] marker then — do not treat the delay as delivery failure.`
			);
		}
		case "unknown":
		default:
			return `Steered ${label}: accepted by the tab's control plane; injection timing unverified (activity snapshot missing or stale) — it will see the [steer from dispatcher] marker either in its current turn (if idle) or after the current tool call ends. Do not treat lack of immediate session-file traces as delivery failure.`;
	}
}
