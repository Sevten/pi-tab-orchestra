/**
 * seat-identity-backfill — 裸行身份回填（2026-11-20 拍板四项之一）。
 *
 * 背景：2026-11-20 registry 清账事故（reconcile([]) 误清，40f7891 已修）留下批
 * 裸行：`type: "auto-adopted"` 无 sessionId 无 seat（含 PM 席——route 供给建席
 * 但身份被抹）。后果：seat 门禁按 sessionId 匹配失败 → 看板定时注入 + input
 * 搭便车 + origin 预算提醒三张监督面同失（seat-gate:legacy-no-seat）。
 *
 * 回填口径（纯机械自证，非猜测）：
 *   - 仅限「目标窗 == 本进程所在窗（$TMUX_PANE 解析）」的场景——本进程对自身
 *     env/会话事实（PI 会话 id + sessionFile 路径）有第一手知识；
 *   - 仅回填缺 sessionId 的行；**已有 sessionId 的行绝不触碰**（ownership 不变量：
 *     一个会话文件同时只能被一个 pi 进程打开，回写即越权改账）；
 *   - sessionFile 也不回写已有值（同不变量）；sessionId 与 sessionFile 一并补齐；
 *   - 幂等：行已带身份 = 无动作；行不存在 = 无动作（如实报告）；
 *   - 每次实际回写落 system(subtype=seat-identity-backfill) 事件留痕。
 *
 * 纯函数 + 一个写入口（backfillOwnIdentity），registry/事件由调用方注入，可单测。
 */

import { emitEvent } from "../core/events.ts";
import type { TabRecord } from "./ownership.ts";

export interface OwnIdentityFacts {
	/** 本进程 PI 会话 id（ctx.sessionManager.getSessionId() / PI_SESSION_ID 口径）。 */
	sessionId: string | undefined;
	/** 本进程会话文件绝对路径（ctx.sessionManager.getSessionFile()）。 */
	sessionFile: string | undefined;
	/** 本进程所在 tmux 窗口 id（$TMUX_PANE 解析）。 */
	windowId: string | undefined;
}

export interface BackfillDeps {
	registryLoad(): TabRecord[];
	/** registry.patch（锁内定点补丁）；缺 sessionId 行的回写走这里。 */
	patch(windowId: string, fields: Partial<TabRecord>): TabRecord | undefined;
	emit(record: TabRecord, sessionId: string): void;
}

export interface BackfillOutcome {
	/** 是否发生了实际回写。 */
	backfilled: boolean;
	/** 机械判据明细（诊断/单测断言用）。 */
	reason:
		| "no-window-id"
		| "no-session-id"
		| "no-row"
		| "already-identified"
		| "row-vanished"
		| "backfilled";
}

/**
 * 本席自证回填：本窗行存在且缺 sessionId 时，用自身会话事实回写
 * sessionId/sessionFile。已有 sessionId 的行绝不触碰。
 */
export function backfillOwnIdentity(deps: BackfillDeps, facts: OwnIdentityFacts): BackfillOutcome {
	if (!facts.windowId) return { backfilled: false, reason: "no-window-id" };
	if (!facts.sessionId) return { backfilled: false, reason: "no-session-id" };
	const rows = deps.registryLoad();
	const record = rows.find((t) => t.windowId === facts.windowId);
	if (!record) return { backfilled: false, reason: "no-row" };
	if (typeof record.sessionId === "string" && record.sessionId.trim() !== "") {
		// 已有身份：ownership 不变量优先，绝不回写（哪怕内容与本进程不同——那是账的
		// 问题，不是本函数的授权范围；如实报告即可）。
		return { backfilled: false, reason: "already-identified" };
	}
	const next = deps.patch(facts.windowId, {
		sessionId: facts.sessionId,
		...(facts.sessionFile ? { sessionFile: facts.sessionFile } : {}),
	});
	if (!next) return { backfilled: false, reason: "row-vanished" };
	deps.emit(next, facts.sessionId);
	return { backfilled: true, reason: "backfilled" };
}

/** 事件留痕（system/subtype=seat-identity-backfill）。emit 失败由调用方兜底不阻断。 */
export function emitBackfillEvent(
	record: TabRecord,
	sessionId: string,
	by: string,
	stateRoot?: string,
): void {
	emitEvent(
		{
			type: "system",
			subtype: "seat-identity-backfill",
			tab: record.label,
			...(record.project ? { project: record.project } : {}),
			sessionId,
			windowId: record.windowId,
			by,
		},
		...(stateRoot ? [{ stateRoot }] : []),
	);
}

/* ------------------------------------------------------------------ */
/* ② 钉座写点身份回填（同口径，目标窗 == 本进程 pane 场景）              */
/* ------------------------------------------------------------------ */

export interface SeatWriteBackfillOutcome {
	/** 是否已回填（回填成功后调用方可继续原 seat 写点）。 */
	backfilled: boolean;
	/** 用户可读说明（未回填时给出如实原因）。 */
	message: string;
}

/**
 * 钉座写点（seatSetPatch 调用方）前置回填：目标行缺 sessionId 且目标窗 ==
 * 本进程 pane → 按同①的自证口径回填；他窗缺身份 → 如实报「行缺身份，无法
 * 锚定」不猜；已有 sessionId → 无动作放行。
 */
export function backfillForSeatWrite(
	deps: BackfillDeps,
	facts: OwnIdentityFacts,
	targetWindowId: string,
	by: string,
): SeatWriteBackfillOutcome {
	if (!facts.windowId || facts.windowId !== targetWindowId) {
		// 他窗：本进程对目标窗的会话事实无第一手知识，不猜。
		const rows = deps.registryLoad();
		const rec = rows.find((t) => t.windowId === targetWindowId);
		const bare = rec && !(typeof rec.sessionId === "string" && rec.sessionId.trim() !== "");
		if (bare) {
			return {
				backfilled: false,
				message: `行 ${targetWindowId} 缺会话身份（裸行），且非本进程所在窗——无法锚定，不猜测。可切到该窗后在窗内执行 /seat，或等其 session_start 自证回填。`,
			};
		}
		return { backfilled: false, message: "" };
	}
	const res = backfillOwnIdentity(deps, facts);
	if (res.reason === "backfilled") {
		return { backfilled: true, message: `已按本进程会话事实回填 ${targetWindowId} 的 sessionId/sessionFile（seat-identity-backfill 留痕）。` };
	}
	return { backfilled: false, message: "" };
}
