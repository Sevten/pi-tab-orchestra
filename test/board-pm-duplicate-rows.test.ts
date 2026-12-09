/**
 * PM-view duplicate/stale rows — characterization-first locks
 * (registry-project-truth single, deliverable 4, 2026-12-08).
 *
 * Root cause (characterized): the tab_board tool line overrides the row
 * source (rowsOverride / snapshotRowsOverride) AFTER the assembly tick
 * already scope-filtered the same frame — a caller whose identity does not
 * match any registry row (adhoc caller: no registry row for its sessionId)
 * gets rows re-projected through a branch that bypasses the dedup joins the
 * main assembly path performs, so days-old stale rows (same session id
 * rotated to a new label) render twice in the PM view.
 *
 * Locks (taskbook acceptance):
 * - PM view renders each registry row exactly once (identity-key dedup);
 * - rows with no live window are not rendered as alive (dead-inferred, not
 *   running) in the tool-line row source.
 *
 * The repair is at the source: the tool line consumes the assembly tick
 * frame's own rows (already annotated/identity-joined) instead of
 * re-projecting a second, unjoined row set; the identity-key dedup is
 * asserted at the fold boundary (identityKeyOf), the single attribution
 * point both lines share.
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { identityKeyOf } from "../domain/identity-key.ts";
import { foldProjection, projectionRowFor, type ProjectionTab } from "../domain/projection.ts";
import { mergeSnapshots, type TabRecord } from "../domain/board/board-render.ts";

/** Registry-like file fixture (tab_board tool line reads rows via openRegistry). */
function withRegistry(tabs: Record<string, unknown>[]): { reg: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "pps-dup-"));
	const reg = join(dir, "tabs.json");
	writeFileSync(reg, JSON.stringify({ tabs }));
	return { reg, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("PM view duplicate/stale rows (characterize-first)", () => {
	test("identity-key fold: same sessionId under two labels folds into one row (no duplicate)", () => {
		// Days-old label + current label for the SAME worker session id: the
		// projection must render one row keyed by sessionId, not two rows.
		const events = [
			{ v: 1, id: "e1", at: "2026-12-01T00:00:00Z", type: "spawn", tab: "old-stale-label", sessionId: "W", project: "/proj" },
			{ v: 1, id: "e2", at: "2026-12-07T00:00:00Z", type: "spawn", tab: "current-label", sessionId: "W", project: "/proj" },
		];
		const proj = foldProjection(events as never);
		const labels = [...proj.tabs.values()].filter((t) => t.sessionId === "W").map((t) => t.tab);
		assert.equal(labels.length, 1, `same-identity rows fold into one (got ${JSON.stringify(labels)})`);
		assert.equal(proj.tabs.get("W")?.tab, "current-label", "current label wins display");
	});

	test("projectionRowFor by sessionId returns the folded single row (PM view join surface)", () => {
		const events = [
			{ v: 1, id: "e1", at: "2026-12-01T00:00:00Z", type: "spawn", tab: "old", sessionId: "W", project: "/proj" },
			{ v: 1, id: "e2", at: "2026-12-07T00:00:00Z", type: "spawn", tab: "new", sessionId: "W", project: "/proj" },
		];
		const proj = foldProjection(events as never);
		const row = projectionRowFor(proj, { label: "old", sessionId: "W" });
		assert.ok(row, "row resolvable");
		assert.equal(row!.tab, "new", "display normalized to the current registry label");
	});

	test("mergeSnapshots: stale snapshot row with a rotated sessionId does not duplicate a live ledger row", () => {
		// Ledger has the CURRENT row (sessionId W2, label w); a days-old
		// snapshot still carries the OLD row (same label, sessionId W1, no
		// window). The merged view must hold exactly one row for the label —
		// the stale one must not resurrect as a second running row.
		const ledgerRows: TabRecord[] = [
			{ label: "w", project: "/proj", status: "running", lastAt: "2026-12-07T00:00:00Z", sessionId: "W2" },
		];
		const snapshots = [
			{ label: "w", project: "/proj", sessionId: "W1", phase: "idle", lastEventAt: "2026-12-01T00:00:00Z" },
		];
		const merged = mergeSnapshots(ledgerRows, snapshots);
		assert.equal(merged.filter((r) => r.label === "w").length, 1, "one row per identity in the merged view");
	});

	test("tool-line row source: rows with no live window are not alive (dead-inferred, not running)", async () => {
		// The tab_board tool line builds snapshotOverride rows from currentSnapshots()
		// and passes them through annotateSnapshotRunning (source of truth:
		// domain/reconcile-core.ts, verdict=none => dead-inferred). Lock the
		// source-level contract: annotateSnapshotRunning annotates a running row
		// whose label holds no window as dead-inferred, so the PM view never
		// renders a no-live-window row as alive.
		process.env.PI_TAB_ORCHESTRA_REGISTRY = withRegistry([]).reg;
		try {
			const { annotateSnapshotRunning } = await import("../domain/reconcile-core.ts");
			const stale: TabRecord = { label: "gone-row", sessionId: "sid-gone-row", project: "/proj", status: "running", lastAt: "2026-12-01T00:00:00Z" };
			// No ownership context available => conservative no-op is the contract;
			// WITH an available context and an empty window map the row is judged dead.
			const ctx = {
				// Registry says the session maps to a window; tmux says that window is
				// not alive => verdict none (the no-live-window shape).
				windowIdBySessionId: new Map([["sid-gone-row", "@gone"]] as [string, string][]),
				aliveWindowIds: new Set(),
				tabIdBySessionId: new Map(),
				available: true,
			};
			const { records } = annotateSnapshotRunning([stale], new Set(["gone-row"]), ctx as never);
			assert.equal(records[0]!.status, "dead-inferred", "no live window => not alive (annotated at source)");
		} finally {
			delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		}
	});
});
