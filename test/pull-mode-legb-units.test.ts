/**
 * Pull-mode leg B unit locks (supporting the four behavioural locks in
 * pull-mode-legb.test.ts): report-target resolution, pending derivation,
 * ack/tab-id folding, and the removed unread concept.
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pmSessionIdForProject, reportTargetOf } from "../domain/report-target.ts";
import { derivePendingFromReading } from "../domain/pending.ts";
import { foldProjection } from "../domain/projection.ts";
import { readSessionReading } from "../domain/session-reader.ts";
import { filterToDispatched, type RegistryTabView } from "../watchdog/watchdog.ts";
import { countsCol, countsOf, renderBoard } from "../domain/board/board-render.ts";
import type { TabRecord } from "../domain/board/board-render.ts";
import { parseKindMarker } from "../delivery/delivery.ts";

const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
	v: 1, id: `e${Math.random().toString(36).slice(2, 8)}`, at: new Date().toISOString(), ...over,
});

test("pmSessionIdForProject: declared identity match picks the PM row", () => {
	const rows = [
		{ project: "/p/a", sessionId: "PM-A", role: "pm" as const },
		{ project: "/p/a", sessionId: "W-A", role: "worker" as const },
	];
	assert.equal(pmSessionIdForProject(rows, "/p/a"), "PM-A");
});

test("pmSessionIdForProject: released PM rows are skipped", () => {
	const rows = [
		{ project: "/p/a", sessionId: "PM-OLD", role: "pm" as const, releasedAt: "t" },
		{ project: "/p/a", sessionId: "PM-NEW", role: "pm" as const },
	];
	assert.equal(pmSessionIdForProject(rows, "/p/a"), "PM-NEW");
});

test("pmSessionIdForProject: no PM row / no project → null (fail-closed)", () => {
	assert.equal(pmSessionIdForProject([], "/p/a"), null);
	assert.equal(pmSessionIdForProject([{ project: "/p/a", sessionId: "W", role: "worker" as const }], "/p/a"), null);
	assert.equal(pmSessionIdForProject([{ project: "/p/a", sessionId: "PM", role: "pm" as const }], undefined), null);
});

test("reportTargetOf: the dispatch-time field wins over the project PM", () => {
	const rows = [{ project: "/p/a", sessionId: "PM-A", role: "pm" as const }];
	assert.equal(reportTargetOf({ project: "/p/a", reportTarget: "DISPATCHER" }, rows), "DISPATCHER");
});

test("reportTargetOf: inherited field is used even when another PM exists", () => {
	const rows = [{ project: "/p/a", sessionId: "PM-A", role: "pm" as const }];
	assert.equal(reportTargetOf({ project: "/p/a", reportTarget: "A" }, rows), "A", "B spawned by A reports to A");
});

test("reportTargetOf: absent field falls back to the project PM", () => {
	const rows = [{ project: "/p/a", sessionId: "PM-A", role: "pm" as const }];
	assert.equal(reportTargetOf({ project: "/p/a" }, rows), "PM-A");
});

test("reportTargetOf: no row / no target / no PM → null", () => {
	assert.equal(reportTargetOf(null, []), null);
	assert.equal(reportTargetOf({ project: "/p/x" }, []), null);
});

test("filterToDispatched: alert recipient comes from the row reportTarget field", () => {
	const rows: RegistryTabView[] = [{
		windowId: "@1", label: "wk", project: "/p/a", sessionFile: "/tmp/sessions/2026-01-01T00-00-00Z_worker-1.jsonl",
		dispatched: true, reportTarget: "dispatcher-9",
	}];
	const out = filterToDispatched(rows, [], []);
	assert.equal(out.origins.get("worker-1"), "dispatcher-9", "reportTarget wins over PM lookup");
});

test("filterToDispatched: missing reportTarget falls back to the project PM", () => {
	const rows: RegistryTabView[] = [
		{ windowId: "@1", label: "wk", project: "/p/a", sessionFile: "/tmp/sessions/2026-01-01T00-00-00Z_worker-1.jsonl", dispatched: true },
		{ windowId: "@2", label: "pm", project: "/p/a", sessionFile: "/tmp/sessions/2026-01-01T00-00-00Z_pm-1.jsonl", role: "pm", dispatched: true },
	];
	const out = filterToDispatched(rows, [], []);
	assert.equal(out.origins.get("worker-1"), "pm-1");
});

function sessionWith(dir: string, text: string): string {
	const lines = [
		{ type: "session", version: 3, id: "s", timestamp: "t0", cwd: dir },
		{ type: "message", id: "u1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "task" }] } },
		{ type: "message", id: "a1", parentId: "u1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text }] } },
	];
	const file = join(dir, "s.jsonl");
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	return file;
}

function withDir(fn: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "pps-legb-unit-"));
	try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("derivePending: conclusion enters pending with the assistant entry id", () => withDir((dir) => {
	const p = derivePendingFromReading("s", readSessionReading(sessionWith(dir, "done\nkind: 结论")), undefined);
	assert.equal(p?.kind, "结论");
	assert.equal(p?.turnId, "a1");
}));

test("derivePending: question enters pending", () => withDir((dir) => {
	assert.equal(derivePendingFromReading("s", readSessionReading(sessionWith(dir, "?\nkind: 提问")), undefined)?.kind, "提问");
}));

test("derivePending: narration never enters pending", () => withDir((dir) => {
	assert.equal(derivePendingFromReading("s", readSessionReading(sessionWith(dir, "work\nkind: 中间叙述")), undefined), null);
}));

test("derivePending: acked turn is not pending", () => withDir((dir) => {
	assert.equal(derivePendingFromReading("s", readSessionReading(sessionWith(dir, "done\nkind: 结论")), new Set(["a1"])), null);
}));

test("parseKindMarker: unmarked replies fall back to conclusion", () => {
	assert.equal(parseKindMarker("plain reply").kind, "结论");
});

test("projection fold: ack events add turn ids to ackedTurns", () => {
	const proj = foldProjection([
		row({ type: "spawn", tab: "w", sessionId: "s1" }),
		row({ type: "ack", tab: "w", sessionId: "s1", turnId: "a1", disposition: "已交付" }),
	] as never[], {});
	assert.deepEqual([...proj.tabs.get("s1")!.ackedTurns], ["a1"]);
});

test("projection fold: tab-id events recover the T-number for exited rows", () => {
	const proj = foldProjection([
		row({ type: "spawn", tab: "w", sessionId: "s1" }),
		row({ type: "tab-id", tab: "w", sessionId: "s1", tabId: "T77", action: "assign" }),
	] as never[], {});
	assert.equal(proj.tabs.get("s1")!.tabId, "T77");
});

test("board render: no unread column / no unread modifier", () => {
	const rec = { label: "a", project: "p", status: "running", lastAt: "t", counts: { inCount: 2, inQuestions: 1, outCount: 0, unread: 5 } } as unknown as TabRecord;
	// Deliverable 3 (2026-12-11): no per-turn detail on this fixture -> plain form.
	assert.equal(countsCol(rec), "待处置 2");
	assert.equal(countsOf(rec).unread, 5, "field kept for type compatibility but never rendered");
	const out = renderBoard([rec], { now: "t", nowMs: Date.now() });
	assert.ok(!out.includes("未读"), "no unread column");
});

test("board render: header has no unread segment", () => {
	const rec = { label: "a", project: "p", status: "running", lastAt: "t", counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 3 } } as unknown as TabRecord;
	const head = renderBoard([rec], { now: "t", nowMs: Date.now() }).split("\n")[0]!;
	assert.match(head, /活窗 1/);
	assert.ok(!head.includes("未读"));
});

test("parseKindMarker: explicit question marker is recognized", () => {
	assert.equal(parseKindMarker("staging or prod?\nkind: 提问").kind, "提问");
});

test("reportTargetOf: blank field falls back to the project PM", () => {
	const rows = [{ project: "/p/a", sessionId: "PM-A", role: "pm" as const }];
	assert.equal(reportTargetOf({ project: "/p/a", reportTarget: "  " }, rows), "PM-A");
});
