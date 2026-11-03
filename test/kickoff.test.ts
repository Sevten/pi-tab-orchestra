import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { test } from "node:test";
import {
	buildKickoffEnv,
	claimKickoffMail,
	discardKickoffMail,
	kickoffMailPending,
	parseKickoffEnv,
	watchKickoff,
	writeKickoffMail,
	type WatcherDeps,
} from "../kickoff.ts";
import { probeScreenState } from "../tabs.ts";

/* env + mail roundtrip ------------------------------------------------ */

test("kickoff env: build/parse roundtrip, malformed rejected", () => {
	const { env, nonce } = buildKickoffEnv("/m", "abc123");
	assert.deepEqual(env, { nonce: "abc123", mailbox: "/m" });
	assert.equal(nonce, "abc123");
	assert.deepEqual(parseKickoffEnv(JSON.stringify(env)), env);
	assert.equal(parseKickoffEnv(undefined), null);
	assert.equal(parseKickoffEnv("not json"), null);
	assert.equal(parseKickoffEnv(JSON.stringify({ nonce: "x" })), null);
});

test("kickoff mail: write → pending → claim once → gone", () => {
	const dir = mkdtempSync("/tmp/pps-ko-");
	try {
		writeKickoffMail(dir, { nonce: "n1", label: "b", message: "task text", at: "t" });
		assert.equal(kickoffMailPending(dir, "n1"), true);
		assert.equal(claimKickoffMail(dir, "n1"), "task text");
		assert.equal(kickoffMailPending(dir, "n1"), false);
		assert.equal(claimKickoffMail(dir, "n1"), null); // exactly once
		// discard is idempotent
		writeKickoffMail(dir, { nonce: "n2", label: "b", message: "x", at: "t" });
		discardKickoffMail(dir, "n2");
		discardKickoffMail(dir, "n2");
		assert.equal(kickoffMailPending(dir, "n2"), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* watcher -------------------------------------------------------------- */

function makeDeps(over: Partial<WatcherDeps> = {}): {
	deps: WatcherDeps;
	notified: string[];
	pasted: string[];
} {
	const notified: string[] = [];
	const pasted: string[] = [];
	const deps: WatcherDeps = {
		windowId: "@1",
		label: "b",
		nonce: "n",
		mailboxDir: "/m",
		message: "task",
		pending: () => true,
		discard: () => {},
		windowAlive: async () => true,
		probeScreen: async () => "ready" as const,
		paste: async (m) => {
			pasted.push(m);
			return true;
		},
		notify: (t) => notified.push(t),
		timeoutMs: 100,
		intervalMs: 10,
		sleep: () => Promise.resolve(),
		...over,
	};
	return { deps, notified, pasted };
}

test("watcher: claimed during wait → silent success, no notify", async () => {
	let pending = true;
	const { deps, notified } = makeDeps({ pending: () => pending });
	// first check pending, then tab claims before timeout
	const p = watchKickoff(deps);
	pending = false;
	await p;
	assert.deepEqual(notified, []);
});

test("watcher: window died → honest failure notification", async () => {
	const { deps, notified } = makeDeps({ windowAlive: async () => false });
	await watchKickoff(deps);
	assert.equal(notified.length, 1);
	assert.match(notified[0], /died before taking its kickoff/);
});

test("watcher: timeout + ready screen → paste fallback + discard", async () => {
	let discarded = false;
	const { deps, notified, pasted } = makeDeps({
		// pending stays true: never claimed
		discard: () => (discarded = true),
	});
	await watchKickoff(deps);
	assert.deepEqual(pasted, ["task"]);
	assert.equal(discarded, true);
	assert.equal(notified.length, 1);
	assert.match(notified[0], /pasted as a fallback/);
});

test("watcher: timeout + paste fails → manual guidance", async () => {
	const { deps, notified } = makeDeps({
		paste: async () => false,
	});
	await watchKickoff(deps);
	assert.match(notified[0], /fallback paste failed/);
});

test("watcher: timeout + blocked screen (trust dialog) → ask the user", async () => {
	const { deps, notified, pasted } = makeDeps({
		probeScreen: async () => "blocked" as const,
	});
	await watchKickoff(deps);
	assert.deepEqual(pasted, []); // never paste into a dialog
	assert.match(notified[0], /stuck on a dialog/);
});

test("watcher: timeout + unknown screen → ask the user", async () => {
	const { deps, notified } = makeDeps({
		probeScreen: async () => "unknown" as const,
	});
	await watchKickoff(deps);
	assert.match(notified[0], /has not become ready/);
});

/* probeScreenState ------------------------------------------------------ */

function fakeRun(win: string, cap: string) {
	return async (args: string[]) => {
		if (args[0] === "list-windows")
			return { ok: true, stdout: win, stderr: "" };
		if (args[0] === "capture-pane")
			return { ok: true, stdout: cap, stderr: "" };
		return { ok: false, stdout: "", stderr: "bad" };
	};
}
const WIN_FMT = "@5\t%9\t1\tname\t0\t1\t%s\t/path";

test("probeScreenState: classifies ready / blocked / unknown / gone", async () => {
	assert.equal(await probeScreenState(fakeRun(WIN_FMT.replace("%s", "pi"), "composer"), "@5"), "ready");
	assert.equal(await probeScreenState(fakeRun(WIN_FMT.replace("%s", "pi"), "Project trust"), "@5"), "blocked");
	assert.equal(await probeScreenState(fakeRun(WIN_FMT.replace("%s", "bash"), ""), "@5"), "unknown");
	assert.equal(await probeScreenState(fakeRun(WIN_FMT.replace("%s", "pi"), ""), "@4"), "gone");
	const dead = fakeRun(WIN_FMT.replace("%s", "pi").replace("\t0\t", "\t1\t"), "");
	assert.equal(await probeScreenState(dead, "@5"), "gone");
	assert.equal(await probeScreenState(fakeRun("", ""), "@5"), "gone"); // empty list
});
