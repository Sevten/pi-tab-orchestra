/**
 * Shared test-setup guard (2026-12-09). Every test file imports this FIRST
 * (before any production module load): it flips NODE_ENV to "test" so the
 * test-guard write lock applies regardless of how the suite was launched,
 * arms the degraded-write escalation, and leaves a process-exit sentinel
 * that fails the run if anything was written under the production state
 * root during the test process.
 *
 * Import order is irrelevant for correctness: the module-load-time lock runs
 * on the first import of THIS file, and the runtime checks run at every
 * state-root write (never cached at import time).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { armProductionRootGuard, productionStateRoot } from "../core/test-guard.ts";

// NODE_ENV=test is the discriminator the test-guard checks; set it before any
// production code resolves a write path (module-load-time, idempotent).
process.env["NODE_ENV"] = "test";

// U4 incident hardening (2026-12-11 production hijack): a test process must
// never inherit the real window identity - the megaphone leak re-anchored the
// runner's own registry row by TMUX_PANE. Drop the tmux facts entirely (tests
// are windowless by construction; any window-dependent code sees "not in tmux").
delete process.env["TMUX"];
delete process.env["TMUX_PANE"];
// And never consume a leaked seat token from the dispatching shell.
delete process.env["PI_TAB_ORCHESTRA_SEAT"];

armProductionRootGuard();

/**
 * Snapshot the production state root's write surface at load time and
 * register a process-exit check: if a new file appeared under it during the
 * test process, fail loudly (exit code 3) - the leak is a test bug, not
 * ambient noise. Only files created DURING the run are flagged; pre-existing
 * production content is untouched (append-only discipline).
 */
const PROD_ROOT = productionStateRoot();

function listFilesRecursive(dir: string): Set<string> {
	const out = new Set<string>();
	if (!existsSync(dir)) return out;
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		try {
			const st = statSync(p);
			if (st.isDirectory()) for (const f of listFilesRecursive(p)) out.add(f);
			else out.add(p);
		} catch {
			/* raced file: skip */
		}
	}
	return out;
}

const BEFORE = listFilesRecursive(PROD_ROOT);

/**
 * Ambient-write attribution (2026-12-10 flake root cause, U1 follow-up triage):
 * the sentinel fired on files written by LIVE PRODUCTION processes during a
 * test run, not by the test itself. The observed offender: events/<slug>/write.lock
 * — the cross-process event mutex (core/events.ts acquireLock) is a transient
 * file a production tab holds while appending + fsyncing its events.jsonl
 * (fsync runs under the lock, so the lock can persist for seconds). When it is
 * present at a test child's exit, the child was flagged exit 3 and the WHOLE
 * test file went red even with every test green (PM run: board-pm-duplicate-rows
 * + board-same-view; worker rerun: mailbox-poller-lifecycle + mechanical-
 * reconcile — the file set rotates with timing, same mechanism).
 *
 * Fix = author attribution, not whitelisting the lock: a write.lock whose
 * recorded pid is ALIVE and is not this process was written by someone else
 * (a test's leaked lock carries OUR pid or a dead pid and stays flagged).
 */
function ambientWritten(path: string): boolean {
	if (!path.endsWith("write.lock")) return false;
	try {
		const pid = parseInt(readFileSync(path, "utf8").trim().split(/\s+/)[0] ?? "", 10);
		if (!Number.isFinite(pid) || pid === process.pid) return false; // ours (or corrupt): stay flagged
		process.kill(pid, 0); // alive check
		return true; // a live other process holds it: ambient
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code === "ESRCH" ? false : true; // dead holder pid => not ambient (leak/stale), corrupt read => flag
	}
}

process.on("exit", () => {
	const after = listFilesRecursive(PROD_ROOT);
	const added = [...after].filter((f) => !BEFORE.has(f) && !ambientWritten(f));
	if (added.length > 0) {
		console.error(
			`[test-setup-guard] LEAK: test process wrote ${added.length} file(s) into the production state root (${PROD_ROOT}). First few: ${added.slice(0, 5).join(", ")}`,
		);
		process.exitCode = 3;
	}
});

export { PROD_ROOT, listFilesRecursive, readFileSync as _unusedRead };
void readFileSync;
void resolve;
