import assert from "node:assert/strict";
import { test } from "node:test";
import { checkTargetPath, reportIssues } from "../guards.ts";
import { contractReturn, contractStay, defaultOnComplete, buildKickoff } from "../templates.ts";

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

test("defaultOnComplete per mode", () => {
	assert.equal(defaultOnComplete("adopt"), "return");
	assert.equal(defaultOnComplete("clean"), "stay");
	assert.equal(defaultOnComplete("carry"), "stay");
	assert.equal(defaultOnComplete("auto"), "stay");
});

test("contracts mention routing and policy", () => {
	const ret = contractReturn("origin-proj");
	assert.match(ret, /origin-proj/);
	assert.match(ret, /return_project/);
	const stay = contractStay();
	assert.match(stay, /do not call return_project/);
});

test("buildKickoff concatenates body and contract", () => {
	const msg = buildKickoff("do X", "contract-text");
	assert.match(msg, /^do X\n\ncontract-text$/);
});
