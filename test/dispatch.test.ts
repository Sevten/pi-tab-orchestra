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
	dispatchToTab,
	type DispatchPlan,
} from "../dispatch.ts";
import { findLastEnter, type EntryLike } from "../breadcrumbs.ts";
import { defaultOnComplete } from "../templates.ts";
import type { GitRunner } from "../evidence.ts";

/** Hermetic git fake: every command fails (non-git project). */
const noGit: GitRunner = async () => null;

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

test("writeTabEnterBreadcrumb: carries the dispatch baseline into the enter marker", () => {
	const marker = {
		v: 1,
		origin: { cwd: "/a", sessionId: "s1" },
		label: "l",
		mailbox: "/m",
		baseline: { head: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0", dirty: [], at: "T0" },
	};
	const entries: EntryLike[] = [];
	writeTabEnterBreadcrumb(
		{ appendEntry: (t, d) => entries.push({ type: "custom", customType: t, data: d }) },
		marker,
		() => entries,
	);
	assert.equal(
		findLastEnter(entries)?.baseline?.head,
		"a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
	);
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
				git: noGit,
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
				git: noGit,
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

/* P1 evidence --------------------------------------------------------- */

const B = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
const NOW = "f6e5d4c3b2a1908f7e6d5c4b3a29180f7e6d5c4b";

test("returnFromTab: attaches evidence diffed against the dispatch baseline", async () => {
	const dir = await import("node:fs/promises").then((fs) => fs.mkdtemp("/tmp/pps-ev1-"));
	try {
		const git: GitRunner = async (args) => {
			const key = args.join(" ");
			const out: Record<string, string> = {
				"rev-parse HEAD": `${NOW}\n`,
				"status --porcelain": "",
				[`diff --stat ${B}`]: " a.ts | 2 +-\n 1 file changed",
			};
			return { code: 0, stdout: out[key] ?? "" };
		};
		const entries: EntryLike[] = [
			{
				type: "custom",
				customType: "project-switch-enter",
				data: {
					from: { cwd: "/a", sessionId: "origin-s1", file: "/a/f.jsonl" },
					at: "t",
					baseline: { head: B, dirty: [], at: "T0" },
				},
			},
		];
		const outcome = await returnFromTab(
			{
				appendEntry: () => {},
				tabCwd: "/proj/b",
				tabMeta: null,
				mailboxDir: dir,
				git,
			},
			() => entries,
			"report",
		);
		assert.equal(outcome.ok, true);
		const { listMailFor } = await import("../mailbox.ts");
		const mail = listMailFor(dir, "origin-s1")[0];
		assert.equal(mail.evidence?.head, NOW);
		assert.equal(mail.evidence?.baseline?.head, B);
		assert.match(mail.evidence?.diffStat ?? "", /a\.ts/);
	} finally {
		await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
	}
});

test("returnFromTab: non-git project → evidence null, explicitly written", async () => {
	const dir = await import("node:fs/promises").then((fs) => fs.mkdtemp("/tmp/pps-ev2-"));
	try {
		const entries: EntryLike[] = [
			{
				type: "custom",
				customType: "project-switch-enter",
				data: { from: { cwd: "/a", sessionId: "origin-s1", file: "/a/f.jsonl" }, at: "t" },
			},
		];
		const outcome = await returnFromTab(
			{ appendEntry: () => {}, tabCwd: "/b", tabMeta: null, mailboxDir: dir, git: noGit },
			() => entries,
			"report",
		);
		assert.equal(outcome.ok, true);
		const { listMailFor } = await import("../mailbox.ts");
		const mail = listMailFor(dir, "origin-s1")[0];
		assert.equal("evidence" in mail, true);
		assert.equal(mail.evidence, null);
	} finally {
		await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
	}
});

test("defaultOnComplete re-export stays consistent", () => {
	assert.equal(defaultOnComplete("adopt"), "return");
});

test("dispatchToTab: baseline recorded in marker and registry", async () => {
	const fs = await import("node:fs/promises");
	const { openRegistry } = await import("../ownership.ts");
	const dir = await fs.mkdtemp("/tmp/pps-disp-");
	try {
		const HEAD = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
		const git: GitRunner = async (args) =>
			args[0] === "rev-parse"
				? { code: 0, stdout: `${HEAD}\n` }
				: { code: 0, stdout: " M w.ts\n" };
		let envJson: Record<string, string> | undefined;
		const tmux = {
			spawnTab: async (opts: { envJson?: Record<string, string> }) => {
				envJson = opts.envJson;
				return { ok: true, windowId: "@5", paneId: "%9", message: "" };
			},
			waitForPiReady: async () => ({ ok: true, reason: "ready" }),
			sendText: async () => true,
		};
		const registry = openRegistry(`${dir}/tabs.json`);
		const outcome = await dispatchToTab(
			{
				tmux: tmux as never,
				registry,
				tabs: [],
				origin: { cwd: "/a", sessionId: "origin-s1", file: "/a/f.jsonl" },
				maxTabs: 5,
				git,
			},
			plan({ targetCwd: "/proj/b", onComplete: "return", briefing: "do it" }),
		);
		assert.equal(outcome.ok, true);
		// env marker carries the baseline for tab-side enter breadcrumb + evidence
		const marker = JSON.parse(envJson?.PI_PROJECT_SWITCHER_TAB ?? "{}");
		assert.equal(marker.baseline?.head, HEAD);
		assert.deepEqual(marker.baseline?.dirty, ["M w.ts"]);
		// registry entry carries it too (survives marker loss)
		const rec = registry.load()[0];
		assert.equal(rec.baseline?.head, HEAD);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
