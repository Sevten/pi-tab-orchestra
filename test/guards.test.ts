import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkTargetPath, reportIssues } from "../core/guards.ts";
import { contractReturn, buildKickoff } from "../dispatch/templates.ts";
import { projectHolder } from "../core/guards.ts";

/* guards.ts ---------------------------------------------------------- */

test("checkTargetPath: relative path rejected", () => {
	const r = checkTargetPath({
		path: "relative/dir",
		existsAsDir: true,
		dirEntries: [".git"],
		currentCwd: "/home/u/a",
	});
	assert.equal(r.ok, false);
	if (!r.ok) assert.match(r.error, /absolute/);
});

test("checkTargetPath: same project always allowed", () => {
	const r = checkTargetPath({
		path: "/home/u/a",
		existsAsDir: false,
		dirEntries: [],
		currentCwd: "/home/u/a",
	});
	assert.deepEqual(r, { ok: true, isSameProject: true });
});

test("checkTargetPath: missing dir rejected without mkdir", () => {
	const r = checkTargetPath({
		path: "/home/u/nope",
		existsAsDir: false,
		dirEntries: [],
		currentCwd: "/home/u/a",
	});
	assert.equal(r.ok, false);
	if (!r.ok) assert.match(r.error, /does not exist/);
});

test("checkTargetPath: project marker required", () => {
	const r = checkTargetPath({
		path: "/home/u/plain",
		existsAsDir: true,
		dirEntries: ["readme.txt"],
		currentCwd: "/home/u/a",
	});
	assert.equal(r.ok, false);
	if (!r.ok) assert.match(r.error, /does not look like a project/);
});

test("checkTargetPath: each marker passes", () => {
	for (const marker of [".git", "AGENTS.md", "CLAUDE.md", "package.json", ".pi"]) {
		const r = checkTargetPath({
			path: "/home/u/b",
			existsAsDir: true,
			dirEntries: [marker],
			currentCwd: "/home/u/a",
		});
		assert.deepEqual(r, { ok: true, isSameProject: false });
	}
});

test("reportIssues: skeleton header checked", () => {
	assert.equal(reportIssues("[RETURN REPORT | complete]\nOutcome: done").length, 0);
	assert.equal(reportIssues("all done, trust me").length, 1);
});

/* templates.ts ------------------------------------------------------- */

test("projectHolder: released tabs no longer hold the repo (护栏 20 相位修正)", () => {
	const live = { windowId: "@1", label: "api-1", project: "/proj/api" };
	const released = { windowId: "@2", label: "api-2", project: "/proj/api", releasedAt: "2026-11-08T00:00:00Z" };
	assert.equal(projectHolder([live, released], "/proj/api"), live);
	assert.equal(projectHolder([released], "/proj/api"), undefined);
	assert.equal(projectHolder([released], "/proj/api/"), undefined);
});

test("contractReturn is the only dispatch contract (B3 收编: stay 已删除; U1 pull-mode copy)", () => {
	const ret = contractReturn("origin-proj");
	assert.match(ret, /origin-proj/);
	assert.match(ret, /Workers have no sending permission/);
	assert.match(ret, /branch commit \+ push/);
	assert.match(ret, /tab_history\(label\)/);
	assert.doesNotMatch(ret, /mails your final reply|delivery is mechanical/i);
});

test("buildKickoff concatenates body and contract", () => {
	const msg = buildKickoff("do X", "contract-text");
	assert.match(msg, /^do X\n\ncontract-text$/);
});
