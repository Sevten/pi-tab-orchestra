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

process.on("exit", () => {
	const after = listFilesRecursive(PROD_ROOT);
	const added = [...after].filter((f) => !BEFORE.has(f));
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
