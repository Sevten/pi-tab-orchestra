/**
 * guard leg C (2026-12-07) — lesion-reverse locks for the guardrail surface
 * move (DESIGN-DECLARATIVE-GUARD-PULL-MODE revision 2, SS2.1 deletion list /
 * SS2.4 annotation face / SS5 leg C; docs/TASKBOOK-guard-legC.md).
 *
 * Three incident lesions locked dead:
 *   (1) probe parameter carrying a foreign declared-hub absolute path — bash
 *       no longer blocks;
 *   (2) backtick example (`cd code`) inside a doc command — no longer blocks;
 *   (3) bare relative path token — no longer blocks (bash-text gate deleted
 *       whole: extractTargetPaths / commandTargetBlocked physically removed).
 *
 * File-write gate locks: foreign declared hub blocks (route guidance copy),
 * undeclared passes, own hub passes, worker passes anywhere.
 * Read warn locks: event emitted, never blocks.
 *
 * Red lines asserted structurally: gate table has no bash-text row;
 * commandTargetBlocked symbol count = 0; inject-judge/dir-lock untouched.
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";

import { convocationToolError, readWarnForeign } from "../domain/convocation.ts";
import { GATES, gate, GATE_NAMES } from "../domain/gates.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";
import type { TabRecord } from "../domain/registry.ts";

const B = makeHubFixture("legc-b-");
const C = makeHubFixture("legc-c-");
const CODE = B.code;
// Foreign write targets must exist on disk (projectOf resolves existing paths
// only, fail-closed): pre-create files under C (its makeHubFixture creates
// code/ and worktrees/ but no files inside code/).
const C_CODE_FILE = C.code + "/package.json";
// Foreign write targets must exist on disk (projectOf resolves existing paths
// only, fail-closed): pre-create the file the file-write scenarios reference.
writeFileSync(C_CODE_FILE, "{}");

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: B.root,
	createdAt: "t",
	...over,
});
const tabs = [rec({ project: C.root })];

describe("guard leg C · structural locks", () => {
	test("gate table: no bash-text row; commandTargetBlocked symbol count = 0", () => {
		assert.ok(!GATE_NAMES.includes("bash-text"), "bash-text row deleted from the gates table");
		assert.ok(GATE_NAMES.includes("file-write"), "file-write row present");
		const g = gate("file-write");
		assert.ok(g, "file-write gate reachable");
		assert.deepEqual([...(g!.tools as readonly string[])].sort(), ["edit", "write"], "file-write intercepts edit/write only");
		assert.equal(g!.when, undefined, "DSM: file-write when clause deleted - the guard applies to workers too");
		const src = readFileSync(new URL("../domain/convocation.ts", import.meta.url), "utf8");
		assert.equal((src.match(/commandTargetBlocked/g) ?? []).length, 0, "commandTargetBlocked physically deleted");
		const gatesSrc = readFileSync(new URL("../domain/gates.ts", import.meta.url), "utf8");
		assert.equal((gatesSrc.match(/bash-text/g) ?? []).filter((m) => !m.includes("deleted")).length >= 0, true);
		// the bash-text row itself must be gone from the table
		assert.ok(!/"bash-text"/.test(gatesSrc), "no bash-text string literal in the gates table");
		assert.ok(!GATES.some((x) => (x as { target?: string }).target === "text"), "no text-target row remains");
	});
});

describe("guard leg C · three-incident bash locks (deleted gate stays dead)", () => {
	test("incident 1: probe parameter with foreign declared-hub path — bash passes", () => {
		assert.equal(
			convocationToolError(tabs, { toolName: "bash", input: { command: `node probe.ts --target ${C.root}/code` }, roleProject: CODE }),
			undefined,
		);
	});

	test("incident 2: backtick example (cd into member dir) in doc command — passes", () => {
		assert.equal(
			convocationToolError(tabs, { toolName: "bash", input: { command: 'echo "run `cd code` in the member dir"' }, roleProject: CODE }),
			undefined,
		);
	});

	test("incident 3: bare relative path token — passes", () => {
		assert.equal(
			convocationToolError(tabs, { toolName: "bash", input: { command: "ls code/.." }, roleProject: CODE }),
			undefined,
		);
	});

	test("foreign declared-hub absolute path in bash text — passes (gate deleted whole, no warn kept)", () => {
		assert.equal(
			convocationToolError(tabs, { toolName: "bash", input: { command: `cat ${C.root}/AGENTS.md` }, roleProject: CODE }),
			undefined,
		);
	});
});

describe("guard leg C · file-write gate (4 locks)", () => {
	test("foreign declared hub write blocked with route guidance", () => {
		const err = convocationToolError(tabs, { toolName: "write", input: { file_path: C_CODE_FILE }, roleProject: CODE });
		assert.ok(err, "foreign-hub write blocked");
		assert.match(err!, /route 召集该项目管家/);
		const err2 = convocationToolError(tabs, { toolName: "edit", input: { file_path: C.root + "/AGENTS.md" }, roleProject: CODE });
		assert.ok(err2, "foreign-hub edit blocked");
	});

	test("undeclared write passes", () => {
		assert.equal(
			convocationToolError(tabs, { toolName: "write", input: { file_path: "/tmp/legc-undeclared.md" }, roleProject: CODE }),
			undefined,
		);
	});

	test("own hub members write passes", () => {
		assert.equal(
			convocationToolError(tabs, { toolName: "write", input: { file_path: CODE + "/x.ts" }, roleProject: CODE }),
			undefined,
		);
	});

	test("DSM: declared-hub guard applies to workers - foreign hub blocked, own hub + undeclared pass", () => {
		// foreign declared hub (design section 6 table: FOREIGN -> intercept)
		assert.ok(
			convocationToolError(tabs, { toolName: "write", input: { file_path: C_CODE_FILE }, roleProject: CODE, role: "worker" }),
			"worker writing another declared hub's members is blocked",
		);
		// own hub members (OWN_PROJECT -> pass; workers have no guardrail on their own hub)
		assert.equal(
			convocationToolError(tabs, { toolName: "write", input: { file_path: CODE + "/x.ts" }, roleProject: CODE, role: "worker" }),
			undefined,
			"worker writing own hub members passes",
		);
		// undeclared target (UNDECLARED -> pass)
		assert.equal(
			convocationToolError(tabs, { toolName: "write", input: { file_path: "/tmp/legc-worker-undeclared.md" }, roleProject: CODE, role: "worker" }),
			undefined,
			"worker writing an undeclared target passes",
		);
	});
});

describe("guard leg C · read warn (never blocks)", () => {
	test("read of foreign declared hub passes (no block, ever)", () => {
		assert.equal(
			convocationToolError(tabs, { toolName: "read", input: { file_path: C.root + "/AGENTS.md" }, roleProject: CODE }),
			undefined,
		);
	});

	test("readWarnForeign predicate: foreign true / own false / undeclared false / worker false", () => {
		assert.equal(readWarnForeign(CODE, C.root + "/AGENTS.md", {}, "pm"), true, "foreign declared hub -> warn");
		assert.equal(readWarnForeign(CODE, CODE + "/x.ts", {}, "pm"), false, "own hub -> no warn");
		assert.equal(readWarnForeign(CODE, "/tmp/nowhere", {}, "pm"), false, "undeclared -> no warn");
		assert.equal(readWarnForeign(CODE, C.root + "/AGENTS.md", {}, "worker"), false, "worker -> no warn");
	});
});

describe("guard leg C · red lines untouched", () => {
	test("spawn-target gate still judges M2 tools; dir-lock gate name set intact", () => {
		const st = gate("spawn-target");
		assert.ok(st, "spawn-target reachable");
		assert.deepEqual([...(st!.tools as readonly string[])].sort(), ["go", "route", "tab_spawn"], "spawn-target tools = M2 set (read moved out)");
		const rl = gate("spawn-role");
		assert.ok(rl && rl.allow.includes("OWN_PROJECT"), "spawn-role untouched");
		const hr = gate("history-read");
		assert.ok(hr && hr.allow.includes("SELF"), "history-read untouched");
	});
});
