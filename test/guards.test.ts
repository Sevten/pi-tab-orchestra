import { test } from "node:test";
import assert from "node:assert/strict";
import {
	checkTargetPath,
	isCoolingDown,
	pairKey,
	reportIssues,
} from "../guards.ts";
import {
	contractReturn,
	contractStay,
	defaultOnComplete,
	buildKickoff,
} from "../templates.ts";
import {
	findLastEnter,
	findLastLeave,
	resolveChain,
	type EntryLike,
} from "../breadcrumbs.ts";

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

test("checkTargetPath: nonexistent dir rejected (no mkdir)", () => {
	const r = checkTargetPath({
		path: "/home/u/missing",
		existsAsDir: false,
		dirEntries: [],
		currentCwd: "/home/u/a",
	});
	assert.equal(r.ok, false);
	if (!r.ok) assert.match(r.error, /never creates directories/);
});

test("checkTargetPath: dir without project markers rejected", () => {
	const r = checkTargetPath({
		path: "/home/u/plain",
		existsAsDir: true,
		dirEntries: ["notes.txt", "photos"],
		currentCwd: "/home/u/a",
	});
	assert.equal(r.ok, false);
	if (!r.ok) assert.match(r.error, /does not look like a project/);
});

test("checkTargetPath: dir with any marker accepted", () => {
	for (const marker of [".git", "AGENTS.md", "CLAUDE.md", "package.json", ".pi"]) {
		const r = checkTargetPath({
			path: "/home/u/b",
			existsAsDir: true,
			dirEntries: ["src", marker],
			currentCwd: "/home/u/a",
		});
		assert.deepEqual(r, { ok: true, isSameProject: false });
	}
});

test("cooldown: rapid reverse switch detected", () => {
	const now = 1_000_000;
	const history = [{ pairKey: pairKey("/a", "/b"), at: now }];
	assert.equal(isCoolingDown("/b", "/a", history, now + 10_000, 300_000), true);
	assert.equal(isCoolingDown("/b", "/c", history, now + 10_000, 300_000), false);
	assert.equal(isCoolingDown("/b", "/a", history, now + 400_000, 300_000), false);
});

test("reportIssues: skeleton header checked", () => {
	assert.equal(reportIssues("[RETURN REPORT | complete]\nOutcome: x").length, 0);
	assert.equal(reportIssues("done!").length, 1);
});

/* templates.ts ------------------------------------------------------- */

test("defaultOnComplete per mode", () => {
	assert.equal(defaultOnComplete("adopt"), "return");
	assert.equal(defaultOnComplete("clean"), "stay");
	assert.equal(defaultOnComplete("carry"), "stay");
	assert.equal(defaultOnComplete("auto"), "stay");
});

test("contractReturn mentions origin project and criteria", () => {
	const c = contractReturn("webapp");
	assert.match(c, /"webapp"/);
	assert.match(c, /committed or verified/);
	assert.match(c, /return_project/);
	assert.match(c, /do not return just to retrieve information/);
});

test("contractStay forbids return_project", () => {
	assert.match(contractStay(), /do not call return_project/);
});

test("buildKickoff appends contract after body", () => {
	const m = buildKickoff("Fix the bug.", contractStay());
	assert.ok(m.startsWith("Fix the bug."));
	assert.match(m, /Dispatch contract/);
});

/* breadcrumbs.ts ----------------------------------------------------- */

const enter = (cwd: string, file: string): EntryLike => ({
	type: "custom",
	customType: "project-switch-enter",
	data: { from: { cwd, file }, at: "2026-09-12T00:00:00Z" },
});
const leave: EntryLike = {
	type: "custom",
	customType: "project-switch-leave",
	data: { to: { cwd: "/b" }, at: "2026-09-12T00:00:00Z" },
};

test("findLastEnter returns latest enter marker", () => {
	assert.equal(findLastEnter([enter("/a", "/a.jsonl"), leave, enter("/c", "/c.jsonl")])?.from.cwd, "/c");
	assert.equal(findLastEnter([leave]), null);
	assert.equal(findLastEnter([]), null);
});

test("findLastLeave returns leave marker", () => {
	assert.equal(findLastLeave([enter("/a", "/a.jsonl"), leave])?.to.cwd, "/b");
	assert.equal(findLastLeave([enter("/a", "/a.jsonl")]), null);
});

test("resolveChain walks to root, stops on cycles and missing markers", async () => {
	// A -> B -> C chain viewed from C's entries.
	const cEntries = [enter("/b", "/b.jsonl")];
	const bEntries = [enter("/a", "/a.jsonl")];
	const loader = async (file: string): Promise<EntryLike[]> =>
		file === "/b.jsonl" ? bEntries : file === "/a.jsonl" ? [] : [];

	const chain = await resolveChain(cEntries, loader);
	assert.equal(chain.length, 2);
	assert.equal(chain[0].file, "/b.jsonl");
	assert.equal(chain[1].file, "/a.jsonl");

	// Cycle guard.
	const cyc: EntryLike[] = [enter("/b", "/b.jsonl")];
	const cycLoader = async (): Promise<EntryLike[]> => [enter("/a", "/b.jsonl")];
	const c2 = await resolveChain(cyc, cycLoader);
	assert.ok(c2.length <= 10);
});

test("resolveChain stops on unreadable origin", async () => {
	const entries = [enter("/a", "/a.jsonl")];
	const loader = async (): Promise<EntryLike[]> => {
		throw new Error("ENOENT");
	};
	const chain = await resolveChain(entries, loader);
	assert.equal(chain.length, 1);
});
