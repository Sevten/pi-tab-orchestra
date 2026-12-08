/**
 * dir-queue-drain — B 单：队列出队的生产适配器（board tick 每拍 void 调用）。
 *
 * 把 domain/dir-queue-runner 的注入面接上真实实现：
 * - holderOf：registry 活行 → tabLockKey 同键判定（async）；
 * - isIdle：probeHolderIdle（ctl getState 优先，快照兜底）；
 * - dispatch：runDispatch 适配器（调用方注入，避免 tools↔board 循环依赖）；
 * - sendMessage：writeDownlink（同 tab_message 投递面）；
 * - steer：callCtl steer（注入空闲回合）。
 *
 * B4 纪律：本函数只写 queue.json / spawn / 注入；队列行由看板渲染层读盘呈现，
 * 不进判变键。
 */
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { openRegistry } from "../domain/registry.ts";
import { findSameKeyHolder, type LockableTab } from "../domain/dir-queue-wiring.ts";
import { probeHolderIdle, runQueueDrain, type QueueDrainDeps } from "../domain/dir-queue-runner.ts";
import { execGit } from "../domain/evidence.ts";
import { writeDownlink } from "../delivery/downlink.ts";
import { callCtl } from "../infra/ctl-socket.ts";
import { ctlSocketPath } from "../domain/snapshot.ts";
import { MAILBOX_DIR } from "../delivery/mailbox.ts";
import { emitEvent } from "../core/events.ts";
import { debugLog } from "../core/debug.ts";

type RegRow = LockableTab & { sessionId?: string; sessionFile?: string; tabId?: string; releasedAt?: string; terminated?: boolean };

function registryRows(): RegRow[] {
	try {
		return openRegistry().load() as RegRow[];
	} catch {
		return [];
	}
}

function rowByRef(ref: string): RegRow | undefined {
	const rows = registryRows();
	return rows.find((r) => r.label === ref || r.tabId === ref || r.sessionId === ref);
}

/** 生产依赖装配。dispatch 由调用方注入（runDispatch 适配器）。 */
export function makeQueueDrainDeps(dispatch: QueueDrainDeps["dispatch"]): QueueDrainDeps {
	return {
		holderOf: async (lockKey) => {
			const rows = registryRows();
			const holder = await findSameKeyHolder(lockKey, rows, { git: execGit });
			if (!holder?.sessionId || !holder.label) return null;
			return {
				sessionId: holder.sessionId,
				tmuxWindowId: holder.windowId,
				label: holder.label,
				project: holder.project,
				cwd: holder.cwd ?? holder.project ?? "",
			};
		},
		isIdle: (holder) => probeHolderIdle(holder.sessionId),
		dispatch,
		sendMessage: async (entry) => {
			const p = entry.payload as { kind: "message"; tabRef: string; text: string; task?: boolean };
			try {
				const row = rowByRef(p.tabRef);
				if (!row?.sessionId) return { ok: false, message: `queued message target ${p.tabRef} no longer resolvable` };
				writeDownlink(
					process.env["PI_TAB_ORCHESTRA_MAILBOX"] ?? MAILBOX_DIR,
					{
						targetSessionId: row.sessionId,
						sender: { label: basename(process.cwd()), project: process.cwd() },
						text: p.text,
						...(p.task ? { task: true } : {}),
						at: new Date().toISOString(),
					},
				);
				return { ok: true, message: `delivered queued ${entry.id}` };
			} catch (err) {
				return { ok: false, message: err instanceof Error ? err.message : String(err) };
			}
		},
		steer: async (entry) => {
			const p = entry.payload as { kind: "steer"; tabRef: string; text: string };
			try {
				const row = rowByRef(p.tabRef);
				if (!row?.sessionId) return { ok: false, message: `queued steer target ${p.tabRef} no longer resolvable` };
				const resp = await callCtl(ctlSocketPath(row.sessionId), { type: "steer", message: p.text });
				return resp.success
					? { ok: true, message: `steered ${row.label ?? p.tabRef}` }
					: { ok: false, message: resp.error?.message ?? "steer rejected" };
			} catch (err) {
				return { ok: false, message: err instanceof Error ? err.message : String(err) };
			}
		},
		sessionFileOf: (sid) => registryRows().find((r) => r.sessionId === sid)?.sessionFile,
		fileExists: existsSync,
		// guard leg C: stale queue-entry cleanup - a message/steer target that
		// no longer resolves to a live registry row (window closed / session
		// retired) drops the entry at drain time instead of waiting forever.
		targetAlive: (ref) => {
			const row = rowByRef(ref);
			return Boolean(row && !row.releasedAt && row.terminated !== true && row.sessionId);
		},
	};
}

/** Production drain tick: fire-and-forget but NEVER silent - any failure
 *  emits a dir-queue `drain-error` event (the 2026-12-08 incident: a
 *  persistently failing drain was indistinguishable from a never-running one
 *  because all error faces were swallowed; see docs/archive/
 *  dqfix-drain-trigger-chain-evidence.md). */
export async function drainQueues(dispatch: QueueDrainDeps["dispatch"]): Promise<{ dequeued: number; marked: number; dropped: number }> {
	try {
		const res = await runQueueDrain(makeQueueDrainDeps(dispatch));
		return { dequeued: res.dequeued.length, marked: res.marked.length, dropped: res.dropped.length };
	} catch (err) {
		try {
			emitEvent(
				{
					type: "system",
					subtype: "dir-queue",
					action: "drain-error",
					note: err instanceof Error ? err.message : String(err),
					by: "agent:dir-queue",
				},
				{},
			);
		} catch {
			/* event face itself unavailable: fall through to debug log */
		}
		debugLog("[pi-tab-orchestra dir-queue]", `drain failed: ${err instanceof Error ? err.message : String(err)}`);
		return { dequeued: 0, marked: 0, dropped: 0 };
	}
}
