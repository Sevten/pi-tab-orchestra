/**
 * Test seam for the pid liveness model (U1): build a synthetic stateRoot +
 * procRoot where a given session is verifiably alive (or dead), then pass
 * both through OwnershipContext { stateRoot, procRoot }.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const ALIVE_TICKS = "54321";

export interface LivenessFixture {
	stateRoot: string;
	procRoot: string;
	/** Make sessionId alive: snapshot + proc declaration + fake process entry. */
	alive(sessionId: string): void;
	/** Make sessionId dead-but-declared: snapshot declares a pid that never lived. */
	dead(sessionId: string): void;
	/** Make a zombie process entry for pid. */
	zombie(pid: number): void;
	/** Make a reused-pid process entry (different ticks from the declaration). */
	reused(sessionId: string, pid: number): void;
	ticks: string;
}

export function livenessFixture(stateRootOverride?: string): LivenessFixture {
	const stateRoot = stateRootOverride ?? mkdtempSync(join(tmpdir(), "pps-u1-fixture-"));
	const procRoot = join(stateRoot, "proc");
	mkdirSync(join(stateRoot, "ctl"), { recursive: true });
	mkdirSync(procRoot, { recursive: true });
	const fakeProc = (pid: number, ticks: string, state = "S") => {
		mkdirSync(join(procRoot, String(pid)), { recursive: true });
		const comm = "(pi test)";
		const dummies = Array.from({ length: 18 }, (_, i) => String(100 + i));
		writeFileSync(join(procRoot, String(pid), "stat"), `${pid} ${comm} ${state} ${dummies.join(" ")} ${ticks}\n`);
	};
	const declare = (sessionId: string, pid: number, ticks: string) => {
		writeFileSync(join(stateRoot, "ctl", `${sessionId}.status.json`), JSON.stringify({ v: 1, sessionId, pid, startedTicks: ticks }));
		writeFileSync(join(stateRoot, "proc", `${pid}.json`), JSON.stringify({ pid, startedAt: "t0", startedTicks: ticks, currentSession: sessionId }));
	};
	return {
		stateRoot,
		procRoot,
		ticks: ALIVE_TICKS,
		alive(sessionId) {
			const pid = 1000 + (hash(sessionId) % 500000);
			fakeProc(pid, ALIVE_TICKS);
			declare(sessionId, pid, ALIVE_TICKS);
		},
		dead(sessionId) {
			declare(sessionId, 2000000 + (hash(sessionId) % 500000), ALIVE_TICKS); // no proc entry
		},
		zombie(pid) {
			fakeProc(pid, ALIVE_TICKS, "Z");
		},
		reused(sessionId, pid) {
			declare(sessionId, pid, ALIVE_TICKS);
			fakeProc(pid, "99999999"); // same pid, different ticks
		},
	};
}

function hash(s: string): number {
	let h = 0;
	for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
	return Math.abs(h);
}

/* ------------------------------------------------------------------ */
/* Real-/proc seeding for production-path tests                        */
/* ------------------------------------------------------------------ */

let nextFakePid = 4_000_000;
export const procRootStack: (string | undefined)[] = [];
const seededPids = new Map<string, number>();

/**
 * Seed a verifiably-alive session through the PRODUCTION read path: unique
 * fake pid, synthetic proc entry, snapshot + proc declaration in `root`, and
 * PI_PPS_PROC_ROOT pointed at the synthetic table. One process can hold many
 * sessions only via distinct pids - this handles that (per-root fake proc dir).
 */
export function seedLiveSession(root: string, sessionId: string): number {
	return seedLiveSessionFull(root, sessionId, {});
}

/** Full form: seedLiveSession + extra snapshot fields written atomically. */
export function seedLiveSessionFull(root: string, sessionId: string, snapFields: Record<string, unknown>): number {
	let fake = join(root, "fakeproc");
	mkdirSync(fake, { recursive: true });
	mkdirSync(join(root, "proc"), { recursive: true });
	// Judgment runs later inside the test, so PI_PPS_PROC_ROOT must still point
	// here at judgment time. Each call snapshots the previous value into
	// procRootStack for restoreProcRoot().
	procRootStack.push(process.env.PI_PPS_PROC_ROOT);
	process.env.PI_PPS_PROC_ROOT = fake;
	const pid = nextFakePid++;
	mkdirSync(join(fake, String(pid)), { recursive: true });
	const dummies = Array.from({ length: 18 }, (_, i) => String(100 + i));
	writeFileSync(join(fake, String(pid), "stat"), `${pid} (pi test) S ${dummies.join(" ")} 54321\n`);
	writeFileSync(join(root, "ctl", `${sessionId}.status.json`), JSON.stringify({ v: 1, sessionId, pid, startedTicks: "54321", ...snapFields }));
	writeFileSync(join(root, "proc", `${pid}.json`), JSON.stringify({ pid, startedAt: "t0", startedTicks: "54321", currentSession: sessionId }));
	// The env stays set: the judgment runs later inside the test against this
	// fixture root; the test's cleanup restores the previous value.
	return pid;
}

/** Restore the synthetic-proc env after a fixture's judgments are done. */
export function restoreProcRoot(prev: string | undefined): void {
	if (prev === undefined) delete process.env.PI_PPS_PROC_ROOT; else process.env.PI_PPS_PROC_ROOT = prev;
}

/** The synthetic proc table path for a fixture root (seedLiveSession wrote it). */
export function fakeProcRoot(root: string): string {
	return join(root, "fakeproc");
}
