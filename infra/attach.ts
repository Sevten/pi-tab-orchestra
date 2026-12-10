/**
 * attach — P10 会话纳管（DESIGN-final §7 Phase 10，▲已决 2026-11-08）。
 *
 * unmanaged（用户手开）窗口经用户显式 /attach 授权后纳入控制面：
 * 获得 tab_steer/tab_abort（+ tab_history）能力。attach 只建立控制关系，
 * 不改变 ownership 真源（attached 记录无 originSessionId、不代表"我 spawn 的"），
 * swap/close 仍走用户自己的 /tabs（attach 不授权搬动/处置用户的窗口）。
 *
 * 纯函数集合：tmux/registry/ctl 探测的接线在 index.ts。
 */

import type { WindowInfo } from "./tabs.ts";
import type { TabRecord } from "../domain/registry.ts";
import { projectOf } from "../domain/project-manifest.ts";
import { stripWindowNamePrefixes } from "../domain/role-identity-backfill.ts";

/** /attach 目标资格判定（纯）。 */
export type AttachTarget =
	| { ok: true; window: WindowInfo }
	| { ok: false; error: string };

export function resolveAttachTarget(
	alive: WindowInfo[],
	managedWindowIds: Iterable<string>,
	selfWindowId: string | undefined,
	windowId: string,
): AttachTarget {
	const win = alive.find((w) => w.windowId === windowId);
	if (!win) {
		return { ok: false, error: `no tmux window ${windowId} — list windows with /tabs.` };
	}
	if (win.dead) {
		return { ok: false, error: `window ${windowId} is dead.` };
	}
	// pi may appear as "pi" or "node" depending on launch style (tabs.ts 同判据)
	if (win.currentCommand !== "pi" && win.currentCommand !== "node") {
		return {
			ok: false,
			error: `window ${windowId} (${win.currentCommand}) is not running pi — /attach only manages pi sessions.`,
		};
	}
	if (windowId === selfWindowId) {
		return { ok: false, error: `window ${windowId} is this window — nothing to attach.` };
	}
	const managed = new Set(managedWindowIds);
	if (managed.has(windowId)) {
		return { ok: false, error: `window ${windowId} is already managed (dispatched or attached); no /attach needed.` };
	}
	return { ok: true, window: win };
}

/** ctl socket 探测结果（sessionId → windowId 由目标会话自报）。 */
export interface SocketProbe {
	sessionId: string;
	/** 控制面应答成功（进程活着）。 */
	live: boolean;
	/** 目标会话 getState 自报的 tmux windowId（旧版扩展无此字段）。 */
	windowId?: string;
}

/** 在探测结果里找出住在该窗口的会话（纯）。 */
export function matchWindowProbe(probes: SocketProbe[], windowId: string): string | undefined {
	return probes.find((p) => p.live && p.windowId === windowId)?.sessionId;
}

/** attached registry 条目构造（纯；入册经 registry.upsert）。 */
export function buildAttachedRecord(
	window: WindowInfo,
	sessionId: string,
	sessionFile: string | undefined,
	now: string,
): TabRecord {
	// manifest leg 2 (§4.3): project = declared identity, cwd = actual dir.
	const cwd = window.currentPath || "";
	return {
		windowId: window.windowId,
		label: stripWindowNamePrefixes(window.name || window.windowId),
		project: projectOf(cwd) ?? (cwd.replace(/\/+$/, "").split("/").filter(Boolean).pop() || cwd),
		...(cwd ? { cwd } : {}),
		// sessionId 必记（socket 路径派生）；sessionFile 尽力（供 tab_history）
		sessionId,
		...(sessionFile ? { sessionFile } : {}),
		type: "attached",
		// /attach is a user-initiated re-adoption of a window the user opened
		// themselves — first-hand user evidence for the creator fact.
		createdBy: { kind: "user" as const, sessionId },
		createdAt: now,
	};
}
