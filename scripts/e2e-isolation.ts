/**
 * e2e-isolation — production-registry leak guard (forensics F3, U1).
 *
 * Every e2e that spawns real pi windows snapshots the production registry row
 * count before/after and fails loudly if it changed. Read-only: this module
 * never writes to the production state root.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Production state root (never the e2e override). */
export function productionRegistryPath(): string {
	return join(homedir(), ".pi", "agent", "pi-tab-orchestra", "tabs.json");
}

/** Row count of the production registry (0 when absent). */
export function productionRegistryRowCount(): number {
	const p = productionRegistryPath();
	if (!existsSync(p)) return 0;
	try {
		const parsed = JSON.parse(readFileSync(p, "utf8")) as { tabs?: unknown[] };
		return Array.isArray(parsed.tabs) ? parsed.tabs.length : 0;
	} catch {
		return -1; // unreadable: report as failure rather than pretend zero
	}
}

/** Assert the production registry row count is unchanged across a run. */
export function assertProductionRegistryUnchanged(before: number): void {
	const after = productionRegistryRowCount();
	if (after !== before) {
		throw new Error(
			`PRODUCTION REGISTRY LEAK: row count changed ${before} -> ${after} during this e2e run. ` +
				`The spawned windows must carry PI_TAB_ORCHESTRA_STATE_ROOT=<isolated temp dir>. ` +
				`Inspect the production registry (tabs.json) and remove only rows this run created (bare rows have no sessionId).`,
		);
	}
}
