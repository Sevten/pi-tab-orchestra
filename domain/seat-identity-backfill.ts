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
 *   - 缺 sessionId 的行：直接回填；已有 sessionId 但 ≠ 本进程的行：走再锚定
 *     判据（见下方 re-anchor 注释块），机械自证同一窗才更新；
 *   - sessionFile 也不回写已有值（同不变量）；sessionId 与 sessionFile 一并补齐；
 *   - 幂等：行已带身份 = 无动作；行不存在 = 无动作（如实报告）；
 *   - 每次实际回写落 system(subtype=seat-identity-backfill) 事件留痕。
 *
 * 纯函数 + 一个写入口（backfillOwnIdentity），registry/事件由调用方注入，可单测。
 */

import { emitEvent } from "../core/events.ts";
import { sanitizeLabel } from "../core/ui-util.ts";
import { resolveSeat, type TabRecord } from "./ownership.ts";

/**
 * 同窗会话轮换再锚定（2026-11-20 缺陷②拍板）：本窗行 sessionId 过期（大管家窗
 * reload 后新会话接管）时，机械自证同一窗后更新行身份。判据三重：
 *   ① 目标窗 == 本 pane（既有）；
 *   ② 行 sessionFile 与本进程 sessionFile 的编码项目目录段一致
 *      （session 目录名形如 `--<encoded-cwd>--/…jsonl`，中段同段即同项目家）；
 *   ③ 旧 sessionFile 已终结（文件不存在，或 mtime 早于本进程 sessionFile 创建）。
 * 三者齐备才动；任一不满足 → 拒触（不猜、无目录段可比对不猜、clear 不碰）。
 *
 * 「绝不触碰」收窄口径：**不同窗绝不触碰，同窗换会话 = 合法再锚定**
 * （2026-11-20 用户实证拍板：大管家 reload 后旧 sessionId 锁行导致
 * deriveCallerProject 落空、route/history 校验拒）。ownership 不变量
 * 「一个会话文件同时只能被一个 pi 进程打开」不受影响——旧会话已终结才写。
 */

export interface OwnIdentityFacts {
	/** 本进程 PI 会话 id（ctx.sessionManager.getSessionId() / PI_SESSION_ID 口径）。 */
	sessionId: string | undefined;
	/** 本进程会话文件绝对路径（ctx.sessionManager.getSessionFile()）。 */
	sessionFile: string | undefined;
	/** 本进程所在 tmux 窗口 id（$TMUX_PANE 解析）。 */
	windowId: string | undefined;
	/**
	 * 本进程上一会话 id（/new 同进程轮换，2026-11-23 三修②）：s.mySessionId
	 * 旧值在身 ∧ 行 sessionId === 旧值 → 同窗同进程轮换铁证，直接重锚（不经
	 * fs 探针——/new 后老文件 mtime 是几秒前，15min 静默判据结构性不满足；
	 * mtime<birthtime 又被 /new 后写动作打穿）。只在【进程内】可信：旧 id 是
	 * 本进程自己记住的，不是猜的。
	 */
	prevSessionId?: string;
}

export interface BackfillDeps {
	registryLoad(): TabRecord[];
	/** registry.patch（锁内定点补丁）；缺 sessionId 行的回写走这里。 */
	patch(windowId: string, fields: Partial<TabRecord>): TabRecord | undefined;
	emit(record: TabRecord, sessionId: string): void;
	/**
	 * 再锚定判据③：旧 sessionFile 是否已终结（不存在于磁盘；或 mtime 早于
	 * 本进程 sessionFile 创建时间；或 mtime 距今超过空闲阈值——默认 15 分钟，
	 * env PI_PPS_REANCHOR_IDLE_MIN 可调。mtime 会被交付/读端 touch，不证明
	 * 活跃，「长时间不再增长」才是可机械判定的终结信号）。由调用方注入 fs
	 * 实现，纯函数可单测；未提供 = 无机械证据 → 拒触。
	 */
	oldSessionTerminated?(oldSessionFile: string, ownSessionFile: string): boolean;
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
		| "backfilled"
		// 再锚定专属（缺陷②）：
		| "reanchored"
		| "reanchor-same-id"
		| "reanchor-no-sessionfile"
		| "reanchor-dir-segment-mismatch"
		| "reanchor-dir-segment-unavailable"
		| "reanchor-old-still-active"
		| "reanchor-no-probe";
}

/**
 * 提取 pi 会话文件的编码项目目录段：sessionFile 形如
 * `<state>/sessions/--<encoded-cwd>--/<ts>_<uuid>.jsonl`，取父目录名去掉首尾
 * `--` 即编码段。任一侧取不到 → undefined（不可比对，不猜）。
 */
export function sessionDirSegment(sessionFile: string | undefined): string | undefined {
	if (!sessionFile) return undefined;
	const dir = sessionFile.replace(/[\\/]+$/, "").split(/[\\/]/).slice(0, -1).pop();
	if (!dir || !dir.startsWith("--") || !dir.endsWith("--")) return undefined;
	return dir.slice(2, -2);
}

/**
 * 本席自证回填：本窗行存在且缺 sessionId 时，用自身会话事实回写
 * sessionId/sessionFile；行 sessionId 与本进程不同（同窗会话轮换）且三重机械
 * 自证齐备时，合法再锚定（更新 sessionId/sessionFile，事件留痕 action=re-anchor）。
 */
export function backfillOwnIdentity(deps: BackfillDeps, facts: OwnIdentityFacts): BackfillOutcome {
	if (!facts.windowId) return { backfilled: false, reason: "no-window-id" };
	if (!facts.sessionId) return { backfilled: false, reason: "no-session-id" };
	const rows = deps.registryLoad();
	const record = rows.find((t) => t.windowId === facts.windowId);
	if (!record) return { backfilled: false, reason: "no-row" };
	const rowSid = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
	if (rowSid && rowSid !== facts.sessionId) {
		// 已有 sessionId 但与本进程不同 → 再锚定判据（缺陷②）。同 id 幂等。
		// 2026-11-23 三修②：进程内同窗轮换（prevSessionId 在身且命中行旧值）
		// 直通——fs 探针三条件在 /new 场景结构性不可达（旧 mtime 几秒前既晚于
		// 新文件 birthtime、又远小于 15min 静默），铁证 = 旧 id 是本进程自己记住的。
		const sameRotation = Boolean(facts.prevSessionId && rowSid === facts.prevSessionId);
		if (!facts.sessionFile) return { backfilled: false, reason: "reanchor-no-sessionfile" };
		if (!sameRotation) {
			const ownSeg = sessionDirSegment(facts.sessionFile);
			const rowSeg = sessionDirSegment(record.sessionFile);
			if (!ownSeg || !rowSeg) return { backfilled: false, reason: "reanchor-dir-segment-unavailable" };
			if (ownSeg !== rowSeg) return { backfilled: false, reason: "reanchor-dir-segment-mismatch" };
			if (!deps.oldSessionTerminated) return { backfilled: false, reason: "reanchor-no-probe" };
			if (!record.sessionFile || !deps.oldSessionTerminated(record.sessionFile, facts.sessionFile)) {
				return { backfilled: false, reason: "reanchor-old-still-active" };
			}
		}
		const next = deps.patch(facts.windowId, {
			sessionId: facts.sessionId,
			sessionFile: facts.sessionFile,
		});
		if (!next) return { backfilled: false, reason: "row-vanished" };
		emitReanchorEvent(next, facts.sessionId);
		return { backfilled: true, reason: "reanchored" };
	}
	if (rowSid) {
		// 同 id：幂等无动作。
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

/**
 * 再锚定事件留痕：system(subtype=seat-identity-backfill, action=re-anchor)。
 * 记录旧 sessionId → 新 sessionId 换防轨迹，供回溯审计（缺陷②拍板：留痕必达）。
 */
export function emitReanchorEvent(
	record: TabRecord,
	sessionId: string,
	stateRoot?: string,
): void {
	emitEvent(
		{
		type: "system",
		subtype: "seat-identity-backfill",
		action: "re-anchor",
		tab: record.label,
		...(record.project ? { project: record.project } : {}),
		...(record.sessionId ? { oldSessionId: record.sessionId } : {}),
		sessionId,
		windowId: record.windowId,
		by: "re-anchor",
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

/* ------------------------------------------------------------------ */
/* 存量窗口名收编（拍板单④，2026-11-21）                                  */
/* ------------------------------------------------------------------ */

export interface RenameDeps {
	/** 本窗现名（tmux rename-window 前提事实；取不到 = 无从对比，不猜）。 */
	currentName(): string | undefined | Promise<string | undefined>;
	/** tmux rename-window 执行器（返回是否成功）。 */
	rename(name: string): Promise<boolean> | boolean;
	/**
	 * 会话文件文本读取（存量 PM 行席位判定用，经 resolveSeat 启发式兜底；
	 * 读不到 = 空串 = pm 候选，与 seatHeuristic 既有口径一致）。未提供时不做
	 * PM 重算（工人/老格式行一律保持 label 原样，克制优先）。
	 */
	readText?(file: string): string;
}

export interface RenameOutcome {
	/** 是否执行了 rename（实际改名或幂等跳过都不算改）。 */
	named: boolean;
	/** 机械判据明细（诊断/单测断言用）。 */
	reason: "no-window-id" | "no-row" | "no-label" | "already-conformant" | "renamed" | "rename-failed";
	/** 最终生效名（成功时）。 */
	name?: string;
}

/**
 * 目标窗名重算（存量收编修复 2026-11-22）：存量行的 label 供给于分层规范
 * 落地（c35a504）之前，原样用作窗名目标 = 收编只对「已经合名」的窗生效，
 * 自相矛盾。重算口径（只算窗名，**不改 registry label**——label 兼作看板
 * 显示与寻址键的一部分，改之牵连面大，窗名是纯显示层）：
 *   - PM 席行（resolveSeat 统一尺：显席/钉座/启发式）→ `<proj>-pm`
 *     （proj 取行 project 路径尾段，projectName 同款）；
 *   - 其余（工人/自动认领/判不了席）→ 既有 label 原样（spawn 时已合规）。
 *
 * 窗名内嵌序号（2026-11-23 拍板）：调用方传入 tmux window_index（index 参数，
 * 可选）时，目标名加序号前缀，形态 `2·pi-tab-orchestra-pm`（index · 规范名）。
 * 缺省（拿不到 index，如纯函数单测/无 tmux 清单）保持无序号形态——不猜不硬编。
 */
export function recalcWindowName(
	rec: TabRecord,
	readText?: (file: string) => string,
	index?: number,
): string {
	const prefix =
		typeof index === "number" && Number.isFinite(index) && index >= 0 ? `${index}·` : "";
	if (readText) {
		try {
			if (resolveSeat(rec, readText).seat === "pm") {
				const proj = sanitizeLabel(
					(rec.project.replace(/\/+$/, "").split("/").pop() || rec.project) || "tab",
				);
				return `${prefix}${proj}-pm`;
			}
		} catch {
			// 判席异常不猜：回落 label 原样
		}
	}
	const trimmed = typeof rec.label === "string" ? rec.label.trim() : "";
	// sanitizeLabel 对空串回落 "tab"——无 label 无从判定时保持空（调用方报 no-label）
	return trimmed ? `${prefix}${sanitizeLabel(trimmed)}` : "";
}

/**
 * 存量收编：session_start/adopt 时按 registry 身份机械 rename-window 到分层
 * 规范名（拍板单④，参照 66f7669 自回填先例的克制口径）：
 *   - 只改本窗（facts.windowId 即本 pane 所在窗）；
 *   - 目标名 = recalcWindowName 重算（存量老格式 label 的 PM 行收编为
 *     `<proj>-pm`；工人行保持 label 原样；registry label 不回写）；
 *   - 窗名内嵌序号（2026-11-23 拍板）：facts.index 可选传 tmux window_index，
 *     目标名形如 `2·pi-tab-orchestra-pm`；缺省保持无序号形态（不猜不硬编）。
 *   - 幂等：窗名已等于规范名 → 无动作；行不存在/无 label → 如实不动；
 *   - 绝不碰他窗；rename 失败不抛（名字是显示层，监督不受影响）。
 */
export async function renameOwnWindowToLabel(
	deps: RenameDeps,
	registryLoad: () => TabRecord[],
	facts: { windowId: string | undefined; index?: number },
): Promise<RenameOutcome> {
	if (!facts.windowId) return { named: false, reason: "no-window-id" };
	const rec = registryLoad().find((t) => t.windowId === facts.windowId);
	if (!rec) return { named: false, reason: "no-row" };
	const target = recalcWindowName(rec, deps.readText, facts.index);
	if (!target) return { named: false, reason: "no-label" };
	if ((await deps.currentName() ?? "").trim() === target) return { named: false, reason: "already-conformant", name: target };
	const ok = await deps.rename(target);
	return ok ? { named: true, reason: "renamed", name: target } : { named: false, reason: "rename-failed" };
}
