import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import {
	buildKickoffEnv,
	claimKickoffMail,
	discardKickoffMail,
	kickoffMailPending,
	parseKickoffEnv,
	watchKickoff,
	writeKickoffMail,
	type WatcherDeps,
} from "../dispatch/kickoff.ts";
import { probeScreenState } from "../infra/tabs.ts";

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

test("watcher: paste fallback also persists a system event (软链消失单 方向③)", async () => {
	const root = mkdtempSync("/tmp/pps-ko-ev-");
	const prev = process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = root;
	process.env["PI_PPS_EVENTS_PROJECT"] = "ko-junk";
	try {
		const { deps } = makeDeps({});
		await watchKickoff(deps);
		const { readEvents, resolveEventsRoot } = await import("../core/events.ts");
		const evs = readEvents(resolveEventsRoot("ko-junk", root));
		const fb = evs.filter((e) => e.type === "system" && e.subtype === "kickoff-fallback");
		assert.equal(fb.length, 1);
		assert.match(String(fb[0].detail ?? ""), /did not self-pick/);
		assert.equal(fb[0].tab, "b");
	} finally {
		if (prev === undefined) delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
		else process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = prev;
		delete process.env["PI_PPS_EVENTS_PROJECT"];
		rmSync(root, { recursive: true, force: true });
	}
});

test("watcher: paste-failed fallback also persists (subtype=kickoff-fallback-failed)", async () => {
	const root = mkdtempSync("/tmp/pps-ko-ev2-");
	const prev = process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = root;
	process.env["PI_PPS_EVENTS_PROJECT"] = "ko-junk2";
	try {
		const { deps } = makeDeps({ paste: async () => false });
		await watchKickoff(deps);
		const { readEvents, resolveEventsRoot } = await import("../core/events.ts");
		const evs = readEvents(resolveEventsRoot("ko-junk2", root));
		const fb = evs.filter((e) => e.type === "system" && e.subtype === "kickoff-fallback-failed");
		assert.equal(fb.length, 1);
	} finally {
		if (prev === undefined) delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
		else process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = prev;
		delete process.env["PI_PPS_EVENTS_PROJECT"];
		rmSync(root, { recursive: true, force: true });
	}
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

/* ---------------- kick 邮件残留老化（§5 首验 backlog） ------------------ */

test("cleanStaleKickMails: 只清过期 kick 邮件，报告/新 kick 不动", async () => {
	const fs = await import("node:fs/promises");
	const { writeKickoffMail, cleanStaleKickMails, resolveKickTtlMs } = await import("../dispatch/kickoff.ts");
	const { writeMail } = await import("../delivery/mailbox.ts");
	const dir = await fs.mkdtemp("/tmp/pps-kickttl-");
	try {
		// 旧 kick（25h 前，mtime 由 utimes 设定）
		writeKickoffMail(dir, { nonce: "old1", label: "a", message: "m", at: "t" });
		const oldPath = `${dir}/kick-old1.json`;
		await fs.utimes(oldPath, new Date(Date.now() - 25 * 3600 * 1000), new Date(Date.now() - 25 * 3600 * 1000));
		// 新 kick（刚写，watcher 放弃场景，仍在 TTL 内）
		writeKickoffMail(dir, { nonce: "new1", label: "b", message: "m", at: "t" });
		// 旧报告邮件（不该被 kick 清理碰）
		writeMail(dir, { originSessionId: "o1", from: { label: "t", project: "p" }, report: "r", at: "t" }, Date.now() - 25 * 3600 * 1000);

		const removed = cleanStaleKickMails(dir, resolveKickTtlMs());
		assert.equal(removed, 1); // 只清旧 kick
		const names = (await fs.readdir(dir)).sort();
		assert.ok(names.includes("kick-new1.json"));
		assert.ok(!names.some((n) => n.startsWith("kick-old1")));
		assert.equal(names.filter((n) => !n.startsWith("kick-")).length, 1); // 报告不动
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("resolveKickTtlMs: env 覆盖，非法回退默认 24h", async () => {
	const { resolveKickTtlMs, DEFAULT_KICK_TTL_MS, KICK_TTL_ENV_VAR } = await import("../dispatch/kickoff.ts");
	assert.equal(resolveKickTtlMs({ [KICK_TTL_ENV_VAR]: "60000" }), 60000);
	assert.equal(resolveKickTtlMs({}), DEFAULT_KICK_TTL_MS);
	assert.equal(resolveKickTtlMs({ [KICK_TTL_ENV_VAR]: "bogus" }), DEFAULT_KICK_TTL_MS);
});

test("watcher: 窗口死亡时清掉无人可认领的 kick 邮件", async () => {
	let discarded = false;
	const { deps } = makeDeps({
		windowAlive: async () => false,
		discard: () => {
			discarded = true;
		},
	});
	await watchKickoff(deps);
	assert.equal(discarded, true); // 不再等 24h TTL
});
