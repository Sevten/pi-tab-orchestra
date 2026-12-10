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

/* ------------------------------------------------------------------ */
/* Delivery-ledger leak guard (D-fix, U2 follow-up 2026-12-10)         */
/* ------------------------------------------------------------------ */

import { readdirSync } from "node:fs";

/**
 * Delivery ids present in the production event ledger (read-only sweep of
 * every slug's events.jsonl for `type:"delivery"` birth lines). The first
 * night's 00e30f was exactly this leak shape: the e2e-driven dispatch of the
 * CALLING process (a real tab_spawn from a worker) wrote a spawn queue entry
 * into the production ledger while the spawned-tab isolation only covered
 * the child. The registry row count guard cannot see it (queued deliveries
 * create no row); the ledger sweep can.
 */
export function productionDeliveryIds(): Set<string> {
	const root = productionRegistryPath().replace(/tabs\.json$/, "");
	const eventsDir = join(root, "events");
	const ids = new Set<string>();
	let slugs: string[] = [];
	try {
		slugs = readdirSync(eventsDir);
	} catch {
		return ids;
	}
	for (const slug of slugs) {
		const p = join(eventsDir, slug, "events.jsonl");
		try {
			const raw = readFileSync(p, "utf8");
			for (const line of raw.split("\n")) {
				if (!line.includes('"type":"delivery"')) continue;
				try {
					const e = JSON.parse(line) as { type?: string; deliveryId?: string };
					if (e.type === "delivery" && typeof e.deliveryId === "string") ids.add(e.deliveryId);
				} catch { /* half line */ }
			}
		} catch {
			continue;
		}
	}
	return ids;
}

/** Assert the production delivery ledger gained no new ids across a run. */
export function assertProductionLedgerUnchanged(before: Set<string>): void {
	const after = productionDeliveryIds();
	const leaked = [...after].filter((id) => !before.has(id));
	if (leaked.length > 0) {
		throw new Error(
			`PRODUCTION DELIVERY LEDGER LEAK: new delivery ids appeared during this e2e run: ${leaked.slice(0, 5).join(", ")}. ` +
				`The dispatching side (enqueue/ledger/queue of the caller) must run under the isolated state root. ` +
				`Inspect the production events slugs and seal only the rows this run created.`,
		);
	}
}
