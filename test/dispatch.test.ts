import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildContract,
	buildDispatchMessage,
	parseTabMarker,
	projectName,
	resolveMode,
	returnFromTab,
	writeTabEnterBreadcrumb,
	type DispatchPlan,
} from "../dispatch.ts";
import { findLastEnter, type EntryLike } from "../breadcrumbs.ts";
import { defaultOnComplete } from "../templates.ts";

function plan(over: Partial<DispatchPlan> = {}): DispatchPlan {
	return {
		mode: "clean",
		targetCwd: "/proj/b",
		briefing: "fix the bug",
		onComplete: "stay",
		...over,
	};
}

test("buildDispatchMessage: clean uses briefing, contract appended", () => {
	const msg = buildDispatchMessage(plan(), "origin");
	assert.match(msg, /^fix the bug/);
	assert.match(msg, /Dispatch contract/);
	assert.match(msg, /stay in this session/i);
});

test("buildDispatchMessage: return contract mentions return_project", () => {
	const msg = buildDispatchMessage(plan({ onComplete: "return" }), "origin");
	assert.match(msg, /return_project/);
});

test("buildDispatchMessage: empty body → no message (manual)", () => {
	assert.equal(buildDispatchMessage(plan({ briefing: undefined }), "o"), "");
});

test("buildContract matches onComplete", () => {
	assert.match(buildContract(plan({ onComplete: "return" }), "o"), /return_project/);
	assert.match(buildContract(plan(), "o"), /do not call return_project/);
});

test("resolveMode: auto resolves by sessionId presence", () => {
	assert.equal(resolveMode("auto", true), "adopt");
	assert.equal(resolveMode("auto", false), "clean");
	assert.equal(resolveMode(undefined, false), "clean");
	assert.equal(resolveMode("carry", false), "carry");
});

test("projectName", () => {
	assert.equal(projectName("/a/b/c"), "c");
	assert.equal(projectName("/a/b/"), "b");
	assert.equal(projectName("/"), "/");
});

/* tab marker --------------------------------------------------------- */

test("parseTabMarker: valid json accepted, malformed rejected", () => {
	const good = parseTabMarker(
		JSON.stringify({ v: 1, origin: { cwd: "/a", sessionId: "s1", file: "/f" }, label: "l", mailbox: "/m" }),
	);
	assert.equal(good?.origin.sessionId, "s1");
	assert.equal(parseTabMarker(undefined), null);
	assert.equal(parseTabMarker("not json"), null);
	assert.equal(
		parseTabMarker(JSON.stringify({ v: 1, origin: { cwd: "/a" }, label: "l", mailbox: "/m" })),
		null, // missing sessionId
	);
});

/* tab enter breadcrumb ----------------------------------------------- */

test("writeTabEnterBreadcrumb: writes once, skips if already entered", () => {
	const marker = {
		v: 1,
		origin: { cwd: "/a", sessionId: "s1", file: "/f" },
		label: "l",
		mailbox: "/m",
	};
	let entries: EntryLike[] = [];
	const sink = {
		appendEntry: (type: string, data?: unknown) => {
			// Mirror the real CustomEntry shape.
			const entry = { type: "custom", customType: type, data } as EntryLike;
			entries.push(entry);
		},
	};
	assert.equal(writeTabEnterBreadcrumb(sink, marker, () => entries), true);
	assert.equal(writeTabEnterBreadcrumb(sink, marker, () => entries), false);
	assert.equal(entries.length, 1);
	assert.equal(findLastEnter(entries)?.from.sessionId, "s1");
});

/* return pipeline ----------------------------------------------------- */

test("returnFromTab: no breadcrumb and no marker → error", async () => {
	const outcome = await returnFromTab(
		{ appendEntry: () => {}, tabCwd: "/b", tabMeta: null },
		() => [],
		"report",
	);
	assert.equal(outcome.ok, false);
	assert.match(outcome.message, /no dispatch breadcrumb/);
});

test("returnFromTab: mails the origin with sender identity", async () => {
	const dir = await import("node:fs/promises").then((fs) => fs.mkdtemp("/tmp/pps-ret-"));
	try {
		const entries: EntryLike[] = [
			{
				type: "custom",
				customType: "project-switch-enter",
				data: { from: { cwd: "/a", sessionId: "origin-s1", file: "/a/f.jsonl" }, at: "t" },
			},
		];
		const appended: { type: string; data?: unknown }[] = [];
		const outcome = await returnFromTab(
			{
				appendEntry: (t, d) => appended.push({ type: t, data: d }),
				tabCwd: "/proj/b",
				tabMeta: null,
				mailboxDir: dir,
			},
			() => entries,
			"[RETURN REPORT | complete]\nOutcome: done",
		);
		assert.equal(outcome.ok, true);
		assert.equal(appended[0].type, "project-switch-leave");
		const { listMailFor } = await import("../mailbox.ts");
		const mail = listMailFor(dir, "origin-s1");
		assert.equal(mail.length, 1);
		assert.equal(mail[0].from.project, "b");
		assert.match(mail[0].report, /complete/);
	} finally {
		await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
	}
});

test("returnFromTab: env marker used when no breadcrumb present", async () => {
	const dir = await import("node:fs/promises").then((fs) => fs.mkdtemp("/tmp/pps-ret2-"));
	try {
		const outcome = await returnFromTab(
			{
				appendEntry: () => {},
				tabCwd: "/b",
				mailboxDir: dir,
				tabMeta: {
					v: 1,
					origin: { cwd: "/a", sessionId: "origin-s2" },
					label: "b-1234",
					mailbox: dir,
				},
			},
			() => [],
			"report",
		);
		assert.equal(outcome.ok, true);
		const { listMailFor } = await import("../mailbox.ts");
		assert.equal(listMailFor(dir, "origin-s2").length, 1);
	} finally {
		await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
	}
});

test("defaultOnComplete re-export stays consistent", () => {
	assert.equal(defaultOnComplete("adopt"), "return");
});
