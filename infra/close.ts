/**
 * tab_close — origin 侧窗口处置的纯判定核心（DESIGN-final 开放设计项
 * 「origin 窗口处置权」2026-11-08 拍板；tmux 操作与台账写入在 index.ts 接线）。
 *
 * 两档：
 * - 常规关闭：已交付（ledger reported/exited/closed）或控制面确认 idle 的
 *   窗口 → 优雅 /quit；
 * - 强制关闭（force）：含运行中会话直接 kill-window——会话 append-only
 *   落盘、关闭可回看，现场不丢（用户已授权 origin 自行判断风险）。
 *
 * Hard red lines: the user's current foreground window, this process's own
 * window, and windows not created by an origin session (user/unknown
 * creator — close rights follow the creator, reopen-creator-rights).
 */

import { tabRef } from "../domain/role.ts";

export interface CloseTabLike {
	windowId: string;
	label: string;
	/** T 号（winid-residue 单：报错文案身份段；缺号只写 label）。 */
	tabId?: string;
	sessionFile?: string;
	/** Creator fact (reopen-creator-rights): who created this tab. See
	 *  TabRecord.createdBy. Close rights follow it: kind "origin" = created
	 *  from a pi session (spawn or reopen alike) → closable by that origin;
	 *  "user" = the user's own window → protected; "unknown" = no
	 *  first-hand evidence → protected (fail-closed). Old rows without the
	 *  field stay protected. */
	createdBy?: { kind: "origin" | "user" | "unknown"; sessionId?: string };
	manual?: boolean;
	/** P10 /attach 纳管记录：只授权 steer/abort，不授权处置。
	 *  补录四十七：auto-adopted（默认全纳管的自动认领行）**授权处置**——这正是
	 *  「默认可管理」的含义；理由仍必填。 */
	type?: "attached" | "auto-adopted";
}

/** 台账相位（board TabStatus 的子集 + undefined=无记录按 running 保守处理）。
 *  dead-inferred（补录十六）：窗口已消亡的推断行，处置面按已交付同侪（不再欠回执）。 */
export type CloseLedgerStatus = "running" | "reported" | "exited" | "closed" | "dead-inferred" | undefined;

export interface CloseDecisionInput {
	tab: CloseTabLike | undefined;
	/** 用户当前前台窗口（tmux current window）。 */
	foregroundWindowId?: string;
	/** 本进程（origin 自己）所在窗口。 */
	ownWindowId?: string;
	/** 控制面 idle 探测：true=idle，false=运行中，null=不可达/未知。 */
	isIdle: boolean | null;
	/** 台账相位（该 tab label）。 */
	ledgerStatus: CloseLedgerStatus;
	force: boolean;
	reason: string | undefined;
	/** codemode 安全边界（CODEMODE-PIPELINE §3.3）：脚本发起的 close（嵌套调用）必须
	 *  显式 confirmClosingViaScript: true，否则拒——防止批量脚本扫光全账式关窗。 */
	confirmClosingViaScript?: boolean;
	/** 调用形态：script（codemode 嵌套调用，带 parentToolCallId）| direct（模型直接调）。 */
	viaScript?: boolean;
}

export type CloseDecision =
	| {
			ok: true;
			/** graceful = /quit（窗口自行退出）；kill = kill-window（含运行中）。 */
			mode: "graceful" | "kill";
			/** 强制关闭仍有未竟任务（台账 running/无记录）→ 转挂账提示。 */
			unfinished: boolean;
	  }
	| { ok: false; error: string };

export function decideClose(input: CloseDecisionInput): CloseDecision {
	const reason = input.reason?.trim();
	if (!reason) {
		return { ok: false, error: "reason is required: every close/kill is audited into the ledger (who, why, when)." };
	}
	// codemode 安全边界（CODEMODE-PIPELINE §3.3 拍板）：脚本发起的 close 必须带显式
	// confirmClosingViaScript: true（脚本内 close 需确认字段，否则拒）——批量关窗
	// 额外门槛，脚本不可静默扫窗。模型直接调用不经此门。
	if (input.viaScript === true && input.confirmClosingViaScript !== true) {
		return {
			ok: false,
			error: "script-initiated close refused: pass confirmClosingViaScript: true explicitly in the script call (codemode safety gate, CODEMODE-PIPELINE §3.3). Before closing, print your close intent (label/reason) with text() for the audit trail.",
		};
	}
	const tab = input.tab;
	if (!tab) {
		return {
			ok: false,
			error: "window is not a managed tab (unknown or gone); tab_close only closes dispatched tabs the registry knows.",
		};
	}
	if (tab.windowId === input.foregroundWindowId || tab.windowId === input.ownWindowId) {
		return {
			ok: false,
			error: `refusing to close ${tabRef(tab)}: it is the foreground window the user is interacting with (or this session's own window). Ask the user to switch away first.`,
		};
	}
	if (tab.type === "attached") {
		return {
			ok: false,
			error: `${tab.label} is a user-opened window attached via /attach — attach authorizes steer/abort only, not closing. The user closes it via /tabs.`,
		};
	}
	// Close rights follow the creator (reopen-creator-rights, 2026-12-10):
	// the manual flag is about the report contract / display source, close
	// protection is decided from the creator fact. user-created and
	// unknown-created (including legacy rows without the field) stay
	// protected; origin-created tabs — spawn OR reopen — are closable by
	// that origin.
	const creatorKind = tab.createdBy?.kind ?? "unknown";
	if (creatorKind !== "origin") {
		return {
			ok: false,
			// Unknown rows have no first-hand evidence of who created them; the
			// message names the manual case (the common protected case) and
			// defers unknowns to /tabs as well.
			error: creatorKind === "user"
				? `${tab.label} was created by the user; origin does not close the user's own windows — use /tabs close instead.`
				: `${tab.label} has no creator evidence (unknown origin) — origin does not close windows it cannot attribute; use /tabs close instead.`,
		};
	}

	const delivered = input.ledgerStatus === "reported" || input.ledgerStatus === "exited" || input.ledgerStatus === "closed" || input.ledgerStatus === "dead-inferred";
	const unfinished = !delivered; // running 或无记录：视为有未竟工作（保守）

	if (input.force) return { ok: true, mode: "kill", unfinished };

	// 常规关闭：已交付，或控制面确认 idle
	if (delivered) return { ok: true, mode: "graceful", unfinished: false };
	if (input.isIdle === true) return { ok: true, mode: "graceful", unfinished: false };
	return {
		ok: false,
		error:
			input.isIdle === false
				? `${tab.label} is mid-run (control plane reports busy). Use force: true to kill it anyway (session files are append-only; nothing written is lost), or tab_abort first.`
				: `${tab.label}'s control plane is unreachable (dead process or stuck UI). Use force: true to kill the window outright.`,
	};
}


/** 机械退出所需的 tmux 面（与 Tmux 结构兼容，测试可注入假实现）。 */
export interface QuitTmux {
	sendKeys(windowId: string, key: string): Promise<boolean>;
	sendText(windowId: string, text: string, submit?: boolean): Promise<boolean>;
	windowAlive(windowId: string): Promise<boolean>;
	killTab(windowId: string): Promise<boolean>;
}

/**
 * 机械优雅退出（2026-11-11 修复「退出指令泄漏成对话输入」）：
 * ①先 Esc 清空 composer / 打断排队输入（否则起回合时 /quit 被拼进用户消息）；
 * ②送 /quit；③窗口必须**真死**——仍存活即在有限等待后立即 kill-window 兜底。
 * 退出绝不进模型回合（实测：/quit 一旦被当输入起回合，模型会回一个 kind:提问
 * 才死，并产出投递/未读/⚑ 假账）。
 */
export async function quitTabMechanically(
	tmux: QuitTmux,
	windowId: string,
	opts: { waitMs?: number; sleepMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ ok: boolean; closedBy: "graceful-quit" | "kill-window" }> {
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const total = opts.waitMs ?? 4000;
	const step = opts.sleepMs ?? 250;
	await tmux.sendKeys(windowId, "Escape").catch(() => false);
	const sent = await tmux.sendText(windowId, "/quit").catch(() => false);
	if (sent) {
		for (let waited = 0; waited < total; waited += step) {
			await sleep(step);
			if (!(await tmux.windowAlive(windowId))) return { ok: true, closedBy: "graceful-quit" };
		}
	}
	const killed = await tmux.killTab(windowId).catch(() => false);
	return { ok: killed, closedBy: "kill-window" };
}

/* ------------------------------------------------------------------ */
/* 关闭清场（机械对账拍板 A，2026-11-24）：两种 closedBy 同口径          */
/* ------------------------------------------------------------------ */

/**
 * 关闭清场（纯注入，可单测）：无论 graceful-quit 还是 kill-window，registry 行
 * 删除与快照文件删除**同步于关闭**——「快照无窗即死」的机械对账兑底不再需要接住
 * 本路径的延迟残留。幂等：行/文件不存在照常成功。
 */
export function cleanupAfterClose(deps: {
	removeRegistryRow(windowId: string): void;
	removeSnapshotFile?(sessionFile: string | undefined): void;
}, tab: { windowId: string; sessionFile?: string }): void {
	deps.removeRegistryRow(tab.windowId);
	deps.removeSnapshotFile?.(tab.sessionFile);
}
