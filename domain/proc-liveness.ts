/**
 * proc-liveness — liveness truth source by pid (U1 of DESIGN-DELIVERY-LOOP §4).
 *
 * Principle P3: liveness belongs to pid, identity belongs to the session,
 * location belongs to self-report. tmux answers no judgment question.
 *
 * The four-step check (DESIGN §4.3), all-true = alive:
 *   1. `ctl/<S>.status.json` exists and declares (pid, startedTicks)
 *   2. `/proc/<pid>` exists and is not a zombie
 *   3. the process start time equals startedTicks (stat field 22, raw ticks;
 *      pid numbers get reused, start ticks do not)
 *   4. `proc/<pid>.json` declares currentSession === S (one process one
 *      current session: /new rotates the declaration, the old session dies)
 *
 * Red lines: pure functions over files + /proc only; the injectable procRoot
 * keeps tests off the real kernel table; zero tmux anywhere in this module
 * (structural lock in test/proc-liveness.test.ts scans this file).
 */
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** Injectable proc root (tests point this at a synthetic directory). */
export const PROC_ROOT_ENV_VAR = "PI_PPS_PROC_ROOT";

export function procRootOf(env: Record<string, string | undefined> = process.env): string {
	const v = env[PROC_ROOT_ENV_VAR];
	return v && v.trim() ? v.trim() : "/proc";
}

export interface ProcStatView {
	/** stat field 3: process state char ("Z" = zombie = dead for our purposes). */
	state: string;
	/** stat field 22: start time in clock ticks since boot (raw string). */
	startTicks: string;
}

/**
 * Read /proc/<pid>/stat fields 3 and 22. Parsing splits after the LAST ")"
 * (comm may contain spaces and parens); tokens then start at field 3, so
 * state = token 0 and starttime = token 19.
 */
export function readProcStat(pid: number, root = procRootOf()): ProcStatView | undefined {
	try {
		const raw = readFileSync(join(root, String(pid), "stat"), "utf8");
		const after = raw.slice(raw.lastIndexOf(")") + 1).trim();
		const tokens = after.split(/\s+/);
		const state = tokens[0] ?? "";
		const startTicks = tokens[19] ?? "";
		if (!state || !startTicks) return undefined;
		return { state, startTicks };
	} catch {
		return undefined; // no such process (or unreadable) = no fact
	}
}

/** Process exists and is not a zombie (step 2 + zombie half of "exists"). */
export function procAlive(pid: number, root = procRootOf()): boolean {
	if (!Number.isFinite(pid) || pid <= 0) return false;
	if (!existsSync(join(root, String(pid)))) return false;
	const st = readProcStat(pid, root);
	if (!st) return false;
	return st.state !== "Z";
}

/* ------------------------------------------------------------------ */
/* Owner declaration: proc/<pid>.json                                  */
/* ------------------------------------------------------------------ */

export interface ProcDeclare {
	pid: number;
	/** Process start time ISO (informational). */
	startedAt: string;
	/** Raw stat field-22 ticks (the judgment value, step 3). */
	startedTicks: string;
	/** The session this process currently runs (one process one session). */
	currentSession: string;
}

export function procDeclarePath(pid: number, stateRoot: string): string {
	return join(stateRoot, "proc", `${pid}.json`);
}

export function readProcDeclare(pid: number, stateRoot: string): ProcDeclare | undefined {
	try {
		const raw = readFileSync(procDeclarePath(pid, stateRoot), "utf8");
		const d = JSON.parse(raw) as ProcDeclare;
		if (typeof d?.pid !== "number" || typeof d?.currentSession !== "string" || typeof d?.startedTicks !== "string") return undefined;
		return d;
	} catch {
		return undefined;
	}
}

/** Owner-side write (session_start, after the lock is held). */
export function writeProcDeclare(d: ProcDeclare, stateRoot: string): void {
	mkdirSync(join(stateRoot, "proc"), { recursive: true });
	writeFileSync(procDeclarePath(d.pid, stateRoot), JSON.stringify(d, null, "\t"));
}

/** Owner-side remove (session_shutdown / idle-exit: whose files who cleans). */
export function removeProcDeclare(pid: number, stateRoot: string): void {
	try {
		unlinkSync(procDeclarePath(pid, stateRoot));
	} catch {
		/* absent - idempotent */
	}
}

/** This process's own start ticks (read once per call; cheap single file). */
export function selfStartTicks(root = procRootOf()): string | undefined {
	return readProcStat(process.pid, root)?.startTicks;
}

/* ------------------------------------------------------------------ */
/* The four-step primitive                                             */
/* ------------------------------------------------------------------ */

export type LivenessVerdict =
	| { alive: true; pid: number }
	| { alive: false; reason: string; pid?: number };

/**
 * The four-step check (DESIGN §4.3). Pure over files + /proc; injectable
 * procRoot for tests. Any step false -> not alive, regardless of whether a
 * snapshot file exists or how fresh it is (freshness is not a criterion).
 */
export function isSessionAlive(
	sessionId: string | undefined,
	stateRoot: string,
	opts?: { procRoot?: string },
): LivenessVerdict {
	const sid = typeof sessionId === "string" ? sessionId.trim() : "";
	if (!sid) return { alive: false, reason: "no session id (cannot verify)" };
	const snapPath = join(stateRoot, "ctl", `${sid}.status.json`);
	if (!existsSync(snapPath)) return { alive: false, reason: "no status snapshot (no declaration)" };
	let snap: { pid?: unknown; startedTicks?: unknown };
	try {
		snap = JSON.parse(readFileSync(snapPath, "utf8")) as { pid?: unknown; startedTicks?: unknown };
	} catch {
		return { alive: false, reason: "status snapshot unreadable" };
	}
	const pid = typeof snap.pid === "number" ? snap.pid : undefined;
	const ticks = typeof snap.startedTicks === "string" ? snap.startedTicks : undefined;
	if (!pid || !ticks) return { alive: false, reason: "snapshot lacks pid/startedTicks declaration" };
	const root = opts?.procRoot ?? procRootOf();
	const st = readProcStat(pid, root);
	if (!st) return { alive: false, reason: `pid ${pid} gone from the process table`, pid };
	if (st.state === "Z") return { alive: false, reason: `pid ${pid} is a zombie`, pid };
	if (st.startTicks !== ticks) return { alive: false, reason: `pid ${pid} start ticks mismatch (pid reused)`, pid };
	const declare = readProcDeclare(pid, stateRoot);
	if (!declare) return { alive: false, reason: `no proc declaration for pid ${pid}`, pid };
	if (declare.currentSession !== sid) {
		return { alive: false, reason: `pid ${pid} now runs session ${declare.currentSession.slice(0, 8)} (rotated)`, pid };
	}
	return { alive: true, pid };
}

/* ------------------------------------------------------------------ */
/* Session lock: holder alive per the primitive decides stealability    */
/* ------------------------------------------------------------------ */

/** Lock path (stateRoot/session-locks/<S>.lock; kept from the prior unit). */
export function sessionLockPath(sessionId: string, root: string): string {
	return join(root, "session-locks", `${sessionId.replace(/[^A-Za-z0-9._-]+/g, "_")}.lock`);
}

/**
 * Stealability (DESIGN §4.6): the holder's pid decides, not the lock mtime.
 * Holder alive (process table + start ticks when recorded) -> refuse;
 * holder dead -> legal takeover. Unreadable content -> stealable (never
 * deadlock on a corrupt lock). The mtime-freshness path is deleted - a
 * suspended-but-alive holder keeps its lock.
 */
export function sessionLockStealable(
	content: string | undefined,
	_mtimeMs: number | undefined,
	_nowMs: number,
	_idleMs?: number,
	opts?: { procRoot?: string },
): boolean {
	if (!content?.trim()) return true;
	const parts = content.trim().split(/\s+/);
	const pid = parseInt(parts[0] ?? "", 10);
	if (!Number.isFinite(pid)) return true; // corrupt: refuse to deadlock on it
	const root = opts?.procRoot ?? procRootOf();
	if (!procAlive(pid, root)) return true; // holder dead: takeover
	// pid alive; if the lock recorded start ticks, a reused pid is still dead:
	const ticks = parts[1];
	if (ticks && /^\d+$/.test(ticks)) {
		const st = readProcStat(pid, root);
		if (!st || st.startTicks !== ticks) return true;
	}
	return false;
}

export interface SessionLockResult {
	ok: boolean;
	/** Refusal carries the current holder (explicit error, never silent parallel). */
	holder?: { pid?: number };
}

/** fs surface for claim/release (injection seam for tests). */
export interface SessionLockIo {
	mkdirRecursive(dir: string): void;
	readFile(path: string): string | undefined;
	statMtimeMs(path: string): number | undefined;
	writeExclusive(path: string, content: string): boolean;
	unlink(path: string): void;
}

/**
 * Claim the session lock (O_EXCL, fail-closed). Refusal paths: lock held by
 * a live process (steal check per the primitive). Content format:
 * `<pid> <startedTicks> <ISO>` - ticks enable pid-reuse-proof steal checks.
 */
export function claimSessionLock(
	sessionId: string,
	root: string,
	io: SessionLockIo,
	opts?: { holderPid?: number; holderTicks?: string; nowMs?: number; procRoot?: string },
): SessionLockResult {
	const path = sessionLockPath(sessionId, root);
	io.mkdirRecursive(join(root, "session-locks"));
	const nowMs = opts?.nowMs ?? Date.now();
	const trySteal = (content: string | undefined, mtimeMs: number | undefined): boolean =>
		sessionLockStealable(content, mtimeMs, nowMs, undefined, { procRoot: opts?.procRoot });
	const holderOf = (content: string | undefined, mtimeMs: number | undefined): SessionLockResult["holder"] => {
		if (!content?.trim()) return mtimeMs !== undefined ? {} : undefined;
		const pid = parseInt(content.trim().split(/\s+/)[0] ?? "", 10);
		// Refusal identity = holder pid; window display stays on the board (P3:
		// location is self-reported display info, never part of a refusal).
		return { ...(Number.isFinite(pid) ? { pid } : {}) };
	};
	let content: string | undefined;
	let mtimeMs: number | undefined;
	try {
		content = io.readFile(path);
		mtimeMs = io.statMtimeMs(path);
	} catch {
		content = undefined;
		mtimeMs = undefined;
	}
	const me = `${opts?.holderPid ?? process.pid} ${opts?.holderTicks ?? ""} ${new Date(nowMs).toISOString()}`.replace(/\s+$/, "");
	if (mtimeMs !== undefined) {
		if (!trySteal(content, mtimeMs)) return { ok: false, holder: holderOf(content, mtimeMs) };
		// Stale holder: clear the dead lock before claiming (writeExclusive is
		// EEXIST-strict; takeover must physically replace the lock).
		try { io.unlink(path); } catch { /* raced claimant deleted it */ }
	}
	const written = io.writeExclusive(path, `${me}\n`);
	if (!written) {
		// Race: someone claimed between our read and write. Re-read and judge.
		try {
			const c2 = io.readFile(path);
			const m2 = io.statMtimeMs(path);
			if (!trySteal(c2, m2)) return { ok: false, holder: holderOf(c2, m2) };
			// stale claimant: clear and retry once (takeover path)
			try { io.unlink(path); } catch { /* raced */ }
			if (!io.writeExclusive(path, `${me}\n`)) return { ok: false, holder: holderOf(io.readFile(path), io.statMtimeMs(path)) };
		} catch {
			return { ok: false };
		}
	}
	return { ok: true };
}

/** Release the session lock (owner-side; idempotent). */
export function releaseSessionLock(sessionId: string, root: string, io: Pick<SessionLockIo, "unlink">): void {
	io.unlink(sessionLockPath(sessionId, root));
}

/** Read the lock holder pid (read-side: dispatch/adopt/reopen held checks). */
export function sessionLockHolderPid(sessionId: string, root: string): number | undefined {
	const path = sessionLockPath(sessionId, root);
	if (!existsSync(path)) return undefined;
	try {
		const pid = parseInt(readFileSync(path, "utf8").trim().split(/\s+/)[0] ?? "", 10);
		return Number.isFinite(pid) ? pid : undefined;
	} catch {
		return undefined;
	}
}

/** Is the session currently held by a live process? (pre-dispatch/adopt check) */
export function sessionHeldByLiveProcess(sessionId: string, root: string, opts?: { procRoot?: string }): boolean {
	const path = sessionLockPath(sessionId, root);
	let content: string | undefined;
	try {
		content = existsSync(path) ? readFileSync(path, "utf8") : undefined;
	} catch {
		return false;
	}
	if (!content?.trim()) return false;
	return !sessionLockStealable(content, undefined, Date.now(), undefined, opts);
}

/** Bystander warning copy (user-facing; Chinese runtime copy is fine). */
export function bystanderWarning(sessionId: string, holder: { pid?: number }): string {
	const pidPart = holder?.pid ? `pid ${holder.pid}` : "另一个进程";
	return `会话 ${sessionId.slice(0, 8)} 已由 ${pidPart} 打开，本窗不受管（不写快照、不领任务、不建行）`;
}
