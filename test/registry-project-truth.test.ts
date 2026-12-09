/**
 * registry-project-truth locks (taskbook docs/TASKBOOK-registry-project-truth.md,
 * 2026-12-08). Root cause: no-declaration hub dispatch fabricated a basename
 * identity ("code") for the registry row project, poisoning relation /
 * board-visible / PM-view projection. Deliverables:
 * 1. dispatch upsert writes the hub-root path (never a basename) even for
 *    undeclared hubs;
 * 2. OWN_WORKER primary source = registry row originSessionId (freshly
 *    dispatched row is visible/history-readable before any delivery);
 * 3. relative-literal row project ("code") never denies - UNDECLARED; dirty
 *    row backfilled at registry load with an event.
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hubRootOf, projectName } from "../dispatch/dispatch.ts";
import { relation } from "../domain/relation.ts";
import { dispatchedBySpawnEvent, dispatchedBySpawnEventWithSeatLineage } from "../domain/relation-facts.ts";
import { checkHistoryLineage } from "../domain/history-lineage.ts";
import { openRegistry, setRegistryRepairSink } from "../domain/registry.ts";

const PM_SID = "11111111-1111-4111-8111-111111111111";
const WORKER_SID = "22222222-2222-4222-8222-222222222222";
const OTHER_SID = "33333333-3333-4333-8333-333333333333";

/** Undeclared hub fixture: temp dir tree, no pi-project front-matter anywhere. */
function undeclaredFixture(): { root: string; code: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "pps-regproj-undeclared-"));
	const code = mkdirSync(join(root, "code"), { recursive: true }) as unknown as string;
	// mkdirSync returns the first created path; recompute deterministically.
	const codeDir = join(root, "code");
	return { root, code: codeDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Declared hub fixture with AGENTS.md at the root. */
function declaredFixture(): { root: string; code: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "pps-regproj-declared-"));
	mkdirSync(join(root, "code"), { recursive: true });
	writeFileSync(join(root, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n\n# hub\n");
	return { root, code: join(root, "code"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

	const evRow = (over: Record<string, unknown> = {}) => ({
		v: 1, id: "e1", at: "2026-12-08T00:00:00Z", type: "spawn", tab: "w", sessionId: WORKER_SID, project: "/proj/worker", originSessionId: PM_SID, ...over,
	});

	/** Event-log fixture: state root with one project slug log. */
	function withEvents(events: unknown[]): { root: string; cleanup: () => void } {
		const root = mkdtempSync(join(tmpdir(), "pps-regproj-events-"));
		mkdirSync(join(root, "events", "proj"), { recursive: true });
		writeFileSync(join(root, "events", "proj", "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
		return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
	}


describe("deliverable 1: row project is an absolute path, never a basename", () => {
	test("hubRootOf: undeclared tree without AGENTS.md -> the target cwd itself (absolute)", () => {
		const f = undeclaredFixture();
		try {
			assert.equal(hubRootOf(f.code), f.code);
		} finally {
			f.cleanup();
		}
	});
	test("hubRootOf: nearest AGENTS.md ancestor wins (declared hub root)", () => {
		const f = declaredFixture();
		try {
			assert.equal(hubRootOf(f.code), f.root);
			assert.equal(hubRootOf(f.root), f.root, "the hub root itself holds AGENTS.md");
		} finally {
			f.cleanup();
		}
	});
	test("hubRootOf always returns an absolute path (lock: fabricated-identity regression)", () => {
		for (const p of ["/a/b/code", "/opt/workspace/projects/x/code", "/x"]) {
			const r = hubRootOf(p);
			assert.ok(r.startsWith("/"), `${p} -> absolute (got ${r})`);
		}
	});
	test("dispatch.ts upsert no longer has the projectName fallback in the project field", () => {
		const text = readFileSync(join(new URL("..", import.meta.url).pathname, "dispatch/dispatch.ts"), "utf8");
		const upsertBlock = text.slice(text.indexOf("deps.registry.upsert"), text.indexOf("createdAt: new Date().toISOString()"));
		assert.match(upsertBlock, /projectOf\(plan\.targetCwd\) \?\? hubRootOf\(plan\.targetCwd\)/, "project = hub-root path");
		assert.ok(!/projectName\(plan\.targetCwd\)/.test(upsertBlock), "no basename fallback in the project field");
	});
	test("projectName stays for display labels only (unchanged behavior)", () => {
		assert.equal(projectName("/a/b/c"), "c");
	});
});

describe("deliverable 2: OWN_WORKER from spawn-event lineage (event source, no row field)", () => {
	const caller = { sessionId: PM_SID, project: "/proj/pm", role: "pm" as const };
	const evRow = (over: Record<string, unknown> = {}) => ({
		v: 1, id: "e1", at: "2026-12-08T00:00:00Z", type: "spawn", tab: "w", sessionId: WORKER_SID, project: "/proj/worker", originSessionId: PM_SID, ...over,
	});
	/** Event-log fixture: state root with one project slug log. */
	function withEvents(events: unknown[]): { root: string; cleanup: () => void } {
		const root = mkdtempSync(join(tmpdir(), "pps-regproj-events-"));
		mkdirSync(join(root, "events", "proj"), { recursive: true });
		writeFileSync(join(root, "events", "proj", "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
		return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
	}
	test("freshly dispatched row (no ledger) with spawn event originSessionId === caller -> OWN_WORKER", () => {
		const f = withEvents([evRow()]);
		try {
			const rel = relation(caller, { kind: "row", sessionId: WORKER_SID, project: "/proj/worker" }, { dispatchedByEvent: (sid, t) => dispatchedBySpawnEvent(sid, t, f.root) });
			assert.equal(rel, "OWN_WORKER");
		} finally {
			f.cleanup();
		}
	});
	test("same row with a DIFFERENT origin on the spawn event -> not OWN_WORKER", () => {
		const f = withEvents([evRow({ originSessionId: OTHER_SID })]);
		try {
			const rel = relation(caller, { kind: "row", sessionId: WORKER_SID, project: "/proj/worker" }, { dispatchedByEvent: (sid, t) => dispatchedBySpawnEvent(sid, t, f.root) });
			assert.notEqual(rel, "OWN_WORKER");
		} finally {
			f.cleanup();
		}
	});
	test("cross-project freshly dispatched worker is board-visible to its dispatcher (board-visible gate, no ledger)", async () => {
		const f = withEvents([evRow()]);
		try {
			const { filterBoardRowsByScope } = await import("../domain/scope.ts");
			const { productionFacts } = await import("../domain/relation-facts.ts");
			const facts = productionFacts(f.root);
			const rows = [{ label: "w", project: "/proj/worker", status: "running", sessionId: WORKER_SID }];
			// productionFacts resolves the state root from process.env; the
			// fixture is a temp dir so the env override is safe (restored after).
			process.env.PI_TAB_ORCHESTRA_STATE_ROOT = f.root;
			const res = filterBoardRowsByScope(rows, { scope: { kind: "pm", project: "/proj/pm" }, callerSessionId: PM_SID });
			assert.deepEqual(res.rows.map((r) => (r as { label: string }).label), ["w"], "visible before any delivery exists (event lineage)");
		} finally {
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			f.cleanup();
		}
	});
	test("dispatch -> immediate tab_history read: allowed (spawn-event lineage edge, no ledger)", () => {
		const f = withEvents([evRow()]);
		try {
			const rows = [
				{ windowId: "@pm", label: "pm", project: "/proj/pm", sessionId: PM_SID, role: "pm" },
				{ windowId: "@w", label: "w", project: "/proj/worker", sessionId: WORKER_SID },
			];
			const v = checkHistoryLineage({ label: "w" }, { callerSessionId: PM_SID, registryRows: rows, env: { PI_TAB_ORCHESTRA_STATE_ROOT: f.root } });
			assert.deepEqual(v, { ok: true }, "spawn-event lineage edge passes history-read");
		} finally {
			f.cleanup();
		}
	});
});

describe("deliverable 3: relative-literal row project hygiene + one-time repair", () => {
	test("literal 'code' row no longer denies the dispatcher (history-read via UNDECLARED + spawn-event lineage)", () => {
		// Event fixture: the dispatch lineage edge (spawn event origin ===
		// caller) lets the literal-'code' row pass even though its project is
		// a fabricated slug (UNDECLARED pass alone would only apply to a
		// caller in the same undeclared shape).
		const f = withEvents([evRow()]);
		try {
			const rows = [
				{ windowId: "@pm", label: "pm", project: "/proj/pm", sessionId: PM_SID, role: "pm" },
				{ windowId: "@w", label: "w", project: "code", sessionId: WORKER_SID },
			];
			const v = checkHistoryLineage({ label: "w" }, { callerSessionId: PM_SID, registryRows: rows, env: { PI_TAB_ORCHESTRA_STATE_ROOT: f.root } });
			assert.deepEqual(v, { ok: true }, "relative literal must not produce a deny");
		} finally {
			f.cleanup();
		}
	});
	test("literal 'code' row without lineage still does not deny by itself (UNDECLARED pass)", () => {
		// The judgment face treats the literal as undeclared: for a caller in
		// the same undeclared shape it is UNDECLARED = pass.
		const rel = relation({ sessionId: OTHER_SID, project: "code" }, { kind: "row", sessionId: WORKER_SID, project: "code" }, {});
		assert.equal(rel, "UNDECLARED", "relative literal -> undeclared, never FOREIGN");
	});
	test("one-time mechanical repair: dirty row (project 'code' + cwd) backfilled to hub root at load, event emitted once", async () => {
		const hub = mkdtempSync(join(tmpdir(), "pps-regproj-hub-"));
		const codeDir = join(hub, "code");
		mkdirSync(codeDir, { recursive: true });
		writeFileSync(join(hub, "AGENTS.md"), "# hub\n");
		const dir = mkdtempSync(join(tmpdir(), "pps-regproj-repair-"));
		const reg = join(dir, "tabs.json");
		writeFileSync(reg, JSON.stringify({ tabs: [{ windowId: "@w", label: "p1-reconcile-scope", project: "code", cwd: codeDir, sessionId: WORKER_SID, createdAt: "t" }] }));
		process.env.PI_TAB_ORCHESTRA_REGISTRY = reg;
		const repairs: string[] = [];
		setRegistryRepairSink((repaired) => repairs.push(...repaired.map((r) => r.label)));
		try {
			const rows = openRegistry(reg).load();
			assert.equal(rows[0]!.project, hub, "dirty row repaired to hub root of cwd");
			assert.equal(repairs.join(","), "p1-reconcile-scope", "repair event logged");
			// Idempotent: second load sees an absolute project, no new repair.
			repairs.length = 0;
			const rows2 = openRegistry(reg).load();
			assert.equal(rows2[0]!.project, hub);
			assert.equal(repairs.length, 0, "idempotent - no re-repair");
			// Row without cwd is left in place (not guessed).
			writeFileSync(reg, JSON.stringify({ tabs: [{ windowId: "@x", label: "no-cwd", project: "code", sessionId: WORKER_SID, createdAt: "t" }] }));
			const rows3 = openRegistry(reg).load();
			assert.equal(rows3[0]!.project, "code", "no cwd -> left in place (UNDECLARED on the judgment face)");
		} finally {
			delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
			setRegistryRepairSink(undefined);
			rmSync(dir, { recursive: true, force: true });
			rmSync(hub, { recursive: true, force: true });
		}
	});
});

describe("deliverable 5 (steering): pending in-turn guard - no conclusion turn mid-turn => null", () => {
	/** Session fixture: lines of pi session jsonl under a temp dir. */
	function withSession(lines: unknown[]): { file: string; dir: string; cleanup: () => void } {
		const dir = mkdtempSync(join(tmpdir(), "pps-regproj-pending-"));
		const file = join(dir, "w.jsonl");
		writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
		return { file, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
	}
	const sessionHead = { type: "session", version: 3, id: "w", timestamp: "t0", cwd: "/tmp" };
	const userMsg = { type: "message", id: "u1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "task" }] } };
	const conclusionMsg = (id: string, parentId: string) => ({ type: "message", id, parentId, timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "done\\nkind: 结论" }] } });
	const toolCallMsg = (id: string, parentId: string) => ({ type: "message", id, parentId, timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "" }, { type: "toolCall", name: "bash", arguments: {} }] } });
	const toolResultMsg = (id: string, parentId: string) => ({ type: "message", id, parentId, timestamp: "t3", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "ok" }] } });

	test("lock: in-turn session (last entry = toolResult) => pending null (no fake 待处置)", async () => {
		const { derivePendingFromReading } = await import("../domain/pending.ts");
		const { readSessionReading } = await import("../domain/session-reader.ts");
		const f = withSession([
			sessionHead,
			userMsg,
			toolCallMsg("a1", "u1"),
			toolResultMsg("tr1", "a1"),
		]);
		try {
			const reading = readSessionReading(f.file);
			assert.equal(derivePendingFromReading("w", reading, undefined), null, "mid-turn: no reply has landed, pending must be null");
		} finally {
			f.cleanup();
		}
	});
	test("lock: in-turn session (last entry = assistant with unclosed toolCall) => pending null", async () => {
		const { derivePendingFromReading } = await import("../domain/pending.ts");
		const { readSessionReading } = await import("../domain/session-reader.ts");
		const f = withSession([
			sessionHead,
			userMsg,
			toolCallMsg("a1", "u1"),
		]);
		try {
			assert.equal(derivePendingFromReading("w", readSessionReading(f.file), undefined), null, "mid-turn toolCall: pending null");
		} finally {
			f.cleanup();
		}
	});
	test("contrast: closed turn (assistant text conclusion) => pending derived", async () => {
		const { derivePendingFromReading } = await import("../domain/pending.ts");
		const { readSessionReading } = await import("../domain/session-reader.ts");
		const f = withSession([
			sessionHead,
			userMsg,
			toolCallMsg("a1", "u1"),
			toolResultMsg("tr1", "a1"),
			conclusionMsg("a2", "u1"),
		]);
		try {
			const p = derivePendingFromReading("w", readSessionReading(f.file), undefined);
			assert.equal(p?.kind, "结论", "closed turn enters pending as before");
		} finally {
			f.cleanup();
		}
	});
});

/* ------------------------------------------------------------------ */
/* identity-key-closure deliverable 3: PM-reload seat lineage lock      */
/* ------------------------------------------------------------------ */

describe("identity-key-closure deliverable 3: lineage follows the PM seat, not the sessionId", () => {
	const evRow = (over: Record<string, unknown> = {}) => ({
		v: 1, id: "e1", at: "2026-12-08T00:00:00Z", type: "spawn", tab: "w", sessionId: WORKER_SID, project: "/proj/worker", originSessionId: PM_SID, ...over,
	});
	function withEventsAndRegistry(events: unknown[], registryRows: unknown[]): { root: string; cleanup: () => void } {
		const root = mkdtempSync(join(tmpdir(), "pps-seatlineage-"));
		mkdirSync(join(root, "events", "proj"), { recursive: true });
		writeFileSync(join(root, "events", "proj", "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
		writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs: registryRows }, null, "\t"));
		return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
	}

	test("PM reload (seat now session B, spawn events carry old origin A) -> OWN_WORKER allowed", () => {
		const NEW_PM_SID = "44444444-4444-4444-8444-444444444444";
		const f = withEventsAndRegistry([evRow({ originSessionId: PM_SID })], [
			// The origin row (PM seat, session A at dispatch time) — project anchor.
			{ windowId: "@1", label: "pm", project: "/proj/pm", sessionId: PM_SID, role: "pm", releasedAt: "2026-12-08T01:00:00Z" },
			// The CURRENT PM seat row: same project, role=pm, new session B.
			{ windowId: "@1", label: "pm", project: "/proj/pm", sessionId: NEW_PM_SID, role: "pm" },
		]);
		try {
			const caller = { sessionId: NEW_PM_SID, project: "/proj/pm", role: "pm" as const };
			const rel = relation(
				caller,
				{ kind: "row", sessionId: WORKER_SID, project: "/proj/worker" },
				{ dispatchedByEvent: (sid, t) => dispatchedBySpawnEventWithSeatLineage(sid, t, f.root) },
			);
			assert.equal(rel, "OWN_WORKER", "seat lineage: current PM of the origin's project inherits the spawn lineage");
		} finally {
			f.cleanup();
		}
	});

	test("unrelated PM C of a different project -> refused (no seat overlap)", () => {
		const C_SID = "55555555-5555-5555-8555-555555555555";
		const f = withEventsAndRegistry([evRow({ originSessionId: PM_SID })], [
			{ windowId: "@1", label: "pm", project: "/proj/pm", sessionId: PM_SID, role: "pm" },
			{ windowId: "@2", label: "pm-c", project: "/other/proj", sessionId: C_SID, role: "pm" },
		]);
		try {
			const caller = { sessionId: C_SID, project: "/other/proj", role: "pm" as const };
			const rel = relation(
				caller,
				{ kind: "row", sessionId: WORKER_SID, project: "/proj/worker" },
				{ dispatchedByEvent: (sid, t) => dispatchedBySpawnEventWithSeatLineage(sid, t, f.root) },
			);
			assert.notEqual(rel, "OWN_WORKER", "unrelated PM seat does not inherit the lineage");
		} finally {
			f.cleanup();
		}
	});

	test("direct match (no reload) still works through the seat-lineage path", () => {
		const f = withEventsAndRegistry([evRow({ originSessionId: PM_SID })], []);
		try {
			const caller = { sessionId: PM_SID, project: "/proj/pm", role: "pm" as const };
			const rel = relation(
				caller,
				{ kind: "row", sessionId: WORKER_SID, project: "/proj/worker" },
				{ dispatchedByEvent: (sid, t) => dispatchedBySpawnEventWithSeatLineage(sid, t, f.root) },
			);
			assert.equal(rel, "OWN_WORKER");
		} finally {
			f.cleanup();
		}
	});
});
