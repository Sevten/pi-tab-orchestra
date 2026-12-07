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
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hubRootOf, projectName } from "../dispatch/dispatch.ts";
import { relation } from "../domain/relation.ts";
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

describe("deliverable 2: OWN_WORKER from registry row originSessionId", () => {
	const caller = { sessionId: PM_SID, project: "/proj/pm", role: "pm" as const };
	test("freshly dispatched row (no ledger) with originSessionId === caller -> OWN_WORKER", () => {
		const rel = relation(caller, { kind: "row", sessionId: WORKER_SID, project: "/proj/worker", originSessionId: PM_SID }, {});
		assert.equal(rel, "OWN_WORKER");
	});
	test("same row with a DIFFERENT origin -> not OWN_WORKER (falls to declarative judgment)", () => {
		const rel = relation(caller, { kind: "row", sessionId: WORKER_SID, project: "/proj/worker", originSessionId: OTHER_SID }, {});
		assert.notEqual(rel, "OWN_WORKER");
	});
	test("cross-project freshly dispatched worker is board-visible to its dispatcher (board-visible gate)", async () => {
		const { filterBoardRowsByScope } = await import("../domain/scope.ts");
		const rows = [{ label: "w", project: "/proj/worker", status: "running", sessionId: WORKER_SID, originSessionId: PM_SID }];
		const res = filterBoardRowsByScope(rows, { scope: { kind: "pm", project: "/proj/pm" }, callerSessionId: PM_SID });
		assert.deepEqual(res.rows.map((r) => (r as { label: string }).label), ["w"], "visible before any delivery exists");
	});
	test("history-read allowed for the freshly dispatched row (no ledger, row lineage)", () => {
		const rows = [
			{ windowId: "@pm", label: "pm", project: "/proj/pm", sessionFile: `/x/x_${PM_SID}.jsonl`, role: "pm" },
			{ windowId: "@w", label: "w", project: "/proj/worker", sessionId: WORKER_SID, originSessionId: PM_SID },
		];
		const v = checkHistoryLineage({ label: "w" }, { callerSessionId: PM_SID, registryRows: rows, env: {} });
		assert.deepEqual(v, { ok: true }, "row originSessionId lineage passes history-read");
	});
});

describe("deliverable 3: relative-literal row project hygiene + one-time repair", () => {
	test("literal 'code' row no longer denies the dispatcher (history-read via UNDECLARED)", () => {
		const rows = [
			{ windowId: "@pm", label: "pm", project: "/proj/pm", sessionFile: `/x/x_${PM_SID}.jsonl`, role: "pm" },
			{ windowId: "@w", label: "w", project: "code", sessionId: WORKER_SID, originSessionId: PM_SID },
		];
		const v = checkHistoryLineage({ label: "w" }, { callerSessionId: PM_SID, registryRows: rows, env: {} });
		assert.deepEqual(v, { ok: true }, "relative literal must not produce a deny");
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
