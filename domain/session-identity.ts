/**
 * session-identity — U4 (DESIGN-SESSION-IDENTITY §3): identity IS the session.
 *
 * session_start = the five rules in the fixed order; the window key appears in
 * none of them. Every identification writes an event (I6: no event, no
 * identification):
 *
 *   1. rowBySessionId(sid)             -> identified (rule 1: session is identity)
 *   2. PI_TAB_ORCHESTRA_SEAT=<T-number> -> fills an EMPTY row once (seat-filled by=token)
 *   3. prevSessionId hits a PM row     -> re-anchor, new T number, readdress (inherited)
 *   4. prevSessionId hits a worker row -> row untouched, tab-offline (worker /new = offline)
 *   5. otherwise                       -> self-claim a fresh worker row (seat-filled by=self-claim)
 *
 * Judgment inputs are FIRST-HAND FACTS ONLY (P2): this session's sessionId,
 * this process's remembered prevSessionId, the dispatcher-delivered seat
 * token. Derived signals (directory segments, window names, labels, cwd)
 * never participate.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { SEAT_ENV_VAR } from "../core/tab-env.ts";
import { emitEvent } from "../core/events.ts";
import { resolveStateRoot } from "./dispositions.ts";
import { allocateTabIdLocked, emitTabIdEvent } from "./tab-id.ts";
import {
	claimSeat,
	rowBySessionId,
	type TabRecord,
	type TabRegistry,
} from "./registry.ts";

export interface SessionIdentityFacts {
	/** This session's sessionId (pi sessionManager). */
	sessionId: string | undefined;
	/** This process's session file path. */
	sessionFile: string | undefined;
	/** This process's PREVIOUS session id (same-process /new rotation only). */
	prevSessionId?: string;
	/** This process's own pid (written onto rows this process claims). */
	pid: number | undefined;
	/** This process's cwd (self-claim row project). */
	cwd: string | undefined;
	/** The window's current tmux name (self-claim label; display only). */
	windowName?: string;
	/** The window's physical key (cached on the row as a display/action fact). */
	tmuxWindowId?: string;
}

export interface SessionIdentityDeps {
	registry: TabRegistry;
	/** State root for identity events + tab counter. */
	stateRoot?: string;
}

export type SessionIdentityOutcome =
	| { rule: 1; row: TabRecord }
	| { rule: 2; row: TabRecord }
	| { rule: 3; row: TabRecord; readdressed: number; newTabId: string }
	| { rule: 4; offlineTabId: string }
	| { rule: 5; row: TabRecord }
	| { rule: "refused"; reason: string };

/**
 * The five rules (fixed order). Pure over registry + first-hand facts; all
 * writes go through the registry's locked write face. The window key never
 * selects a row: rule 1 refreshes the row's windowId cache after a
 * sessionId hit, but the lookup itself is by sessionId.
 */
export function identifySession(deps: SessionIdentityDeps, facts: SessionIdentityFacts): SessionIdentityOutcome {
	const sid = typeof facts.sessionId === "string" ? facts.sessionId.trim() : "";
	if (!sid) return { rule: "refused", reason: "no sessionId (pi session manager did not provide one)" };
	const reg = deps.registry;
	const stateRoot = deps.stateRoot ?? resolveStateRoot();

	// Rule 1: the session IS the identity - hit regardless of window, crash,
	// resume. Refresh the windowId cache + pid (display/action facts only).
	const row1 = rowBySessionId(reg.load(), sid);
	if (row1 && row1.tabId) {
		const refreshed = reg.mutateByTabId(row1.tabId, {
			...(facts.tmuxWindowId ? { windowId: facts.tmuxWindowId } : {}),
			...(facts.pid !== undefined ? { pid: facts.pid } : {}),
			...(facts.sessionFile ? { sessionFile: facts.sessionFile } : {}),
		});
		return { rule: 1, row: refreshed ?? row1 };
	}

	// Rule 2: the seat token fills an EMPTY row once; after that rule 1 owns
	// the binding (S23: a residual token is never read again).
	const token = (process.env[SEAT_ENV_VAR] ?? "").trim();
	if (token && /^T\d+$/.test(token)) {
		const res = claimSeat(reg, token, sid, facts.sessionFile, stateRoot);
		if (res.ok) {
			const filled = reg.load().find((r) => r.tabId === token);
			if (filled) {
				// Record the claiming process's pid (empty-seat recycling input).
				if (facts.pid !== undefined) reg.mutateByTabId(token, { pid: facts.pid });
				return { rule: 2, row: reg.load().find((r) => r.tabId === token) ?? filled };
			}
		}
		// no-row / occupied / duplicate-session: the token is spent either way;
		// fall through to rules 3-5 (never overwrite another row's identity).
	}

	// Rules 3/4: same-process rotation - prevSessionId is first-hand (this
	// process remembered it; nothing on disk guessed it).
	const prev = typeof facts.prevSessionId === "string" ? facts.prevSessionId.trim() : "";
	if (prev) {
		const row3 = rowBySessionId(reg.load(), prev);
		if (row3?.tabId && row3.role === "pm") {
			// Rule 3: PM /new = same row continues as PM, NEW tabId (old one
			// terminated), role/label/project kept; in-flight deliveries are
			// re-addressed by the caller (it owns the mailbox face).
			const { tabId: newId } = allocateTabIdLocked(reg.load(), stateRoot);
			const anchored = reg.mutateByTabId(row3.tabId, {
				sessionId: sid,
				...(facts.sessionFile ? { sessionFile: facts.sessionFile } : {}),
				...(facts.pid !== undefined ? { pid: facts.pid } : {}),
				...(facts.tmuxWindowId ? { windowId: facts.tmuxWindowId } : {}),
				tabId: newId,
			});
			if (anchored) {
				emitTabIdEvent(anchored, newId, undefined, stateRoot);
				const readdressed = readdressDeliveries(prev, sid, stateRoot);
				emitEvent({ type: "system", subtype: "inherited", tabId: newId, sessionId: sid, fromSessionId: prev, toSessionId: sid, role: "pm", readdressed, by: "session_start" } as never, {});
				return { rule: 3, row: anchored, readdressed, newTabId: newId };
			}
			return { rule: "refused", reason: "pm row vanished between load and re-anchor" };
		}
		if (row3?.tabId && row3.role !== "pm") {
			// Rule 4: worker /new = the worker goes offline. The row is untouched
			// (its sessionId still names the old session; the obligation ledger
			// shows any unsettled work); the new session self-claims below.
			emitEvent({
				type: "system",
				subtype: "tab-offline",
				tabId: row3.tabId,
				sessionId: prev,
				reason: "user-new",
				newSessionId: sid,
				...(facts.tmuxWindowId ? { windowId: facts.tmuxWindowId } : {}),
				by: "session_start",
			} as never, {});
			return { rule: 4, offlineTabId: row3.tabId };
		}
	}

	// Rule 5: self-claim a fresh worker row (manual window, or a worker whose
	// previous row just went offline).
	const { tabId: newId } = allocateTabIdLocked(reg.load(), stateRoot);
	const claim: TabRecord = {
		windowId: facts.tmuxWindowId ?? "",
		label: (facts.windowName ?? "").trim() || "pi",
		project: facts.cwd ?? "",
		sessionId: sid,
		...(facts.sessionFile ? { sessionFile: facts.sessionFile } : {}),
		...(facts.pid !== undefined ? { pid: facts.pid } : {}),
		...(facts.tmuxWindowId ? { windowId: facts.tmuxWindowId } : {}),
		createdBy: { kind: "unknown", sessionId: sid },
		manual: true,
		type: "auto-adopted",
		role: "worker",
		tabId: newId,
		createdAt: new Date().toISOString(),
	};
	try {
		reg.upsert(claim);
	} catch (err) {
		return { rule: "refused", reason: `self-claim registry write failed: ${err instanceof Error ? err.message : String(err)}` };
	}
	emitTabIdEvent(claim, newId, undefined, stateRoot);
	emitEvent({ type: "system", subtype: "seat-filled", tabId: newId, sessionId: sid, by: "self-claim" } as never, {});
	const row = reg.load().find((r) => r.tabId === newId);
	return row ? { rule: 5, row } : { rule: "refused", reason: "self-claimed row not found after write" };
}

/**
 * Rule 3 readdressing: in-flight downlink deliveries addressed to the old PM
 * session move to the new one (the dl-*.json carrier is a means, not the
 * ledger - the inherited event records the count). Returns how many moved.
 */
export function readdressDeliveries(prevSessionId: string, newSessionId: string, stateRoot: string): number {
	try {
		const mailRoot = process.env["PI_TAB_ORCHESTRA_MAILBOX"];
		if (!mailRoot) return 0;
		try { statSync(mailRoot); } catch { return 0; }
		let n = 0;
		for (const name of readdirSync(mailRoot).sort()) {
			if (!name.startsWith("dl-") || !name.endsWith(".json")) continue;
			const p = join(mailRoot, name);
			try {
				const dl = JSON.parse(readFileSync(p, "utf8")) as { targetSessionId?: string; kind?: string };
				if (dl.kind !== "downlink" || dl.targetSessionId !== prevSessionId) continue;
				const moved = { ...dl, targetSessionId: newSessionId };
				writeFileSync(p, JSON.stringify(moved, null, "\t") + "\n");
				n++;
			} catch {
				try { unlinkSync(p); } catch { /* unreadable carrier: drop */ }
			}
		}
		void renameSync; void mkdirSync;
		return n;
	} catch {
		return 0;
	}
}
