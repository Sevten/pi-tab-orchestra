import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { test } from "node:test";
import {
	SnapshotState,
	partitionSelfPublished,
	formatTabStatus,
	listSnapshotSessionIds,
	type SnapshotOpts,
	readSnapshotFile,
	removeSnapshotFile,
	snapshotPath,
	summarizeToolArgs,
	writeSnapshotFile,
	type StatusSnapshot,
} from "../snapshot.ts";

function makeState(over: Partial<SnapshotOpts> = {}) {
	let ticks = 0;
	const state = new SnapshotState({
		sessionId: "s1",
		label: "b",
		project: "/proj",
		dispatched: true,
		now: () => `2026-10-22T00:00:${String((ticks += 1)).padStart(2, "0")}Z`,
		...over,
	});
	return state;
}

test("snapshot state: phase lifecycle and turn counting", () => {
	const s = makeState();
	assert.equal(s.render().phase, "idle");
	assert.equal(s.render().turnCount, 0);
	s.onAgentStart();
	assert.equal(s.render().phase, "streaming");
	s.onTurnStart();
	s.onTurnStart();
	assert.equal(s.render().turnCount, 2);
	s.onAgentEnd();
	assert.equal(s.render().phase, "settling");
	s.onSettled();
	assert.equal(s.render().phase, "idle");
	assert.ok(s.render().lastAgentEndAt, "agent end recorded");
});

test("snapshot state: lastTools ring ≤3 and failStreak", () => {
	const s = makeState();
	for (const ok of [true, true, false, false]) {
		s.onToolEnd("bash", `cmd-${s.render().lastTools.length}`, !ok);
	}
	const snap = s.render();
	assert.equal(snap.lastTools.length, 3); // ring capped
	assert.equal(snap.failStreak, 2);
	s.onToolEnd("read", "x", false); // success resets
	assert.equal(s.render().failStreak, 0);
});

test("snapshot state: usage accumulation, cost rounding, contextLevel", () => {
	const s = makeState();
	s.onUsage({ input: 1000, output: 100, cacheRead: 50, cost: 0.0000004 }, 37.4);
	s.onUsage({ input: 500, output: 30, cost: 0.0000006 }, null);
	const u = s.render().usage;
	assert.equal(u.turns, 2);
	assert.equal(u.inputTokens, 1500);
	assert.equal(u.outputTokens, 130);
	assert.equal(u.cacheReadTokens, 50);
	assert.equal(u.costUsd, 0.000001); // rounded to 6 decimals
	assert.equal(u.contextLevel, 0.37); // percent → level, rounded
});

test("snapshot state: dirty flag tracks changes", () => {
	const s = makeState();
	assert.equal(s.isDirty(), true); // initial
	s.render();
	assert.equal(s.isDirty(), false);
	s.onTurnStart();
	assert.equal(s.isDirty(), true);
});

test("summarizeToolArgs: command/path extraction and fallback", () => {
	assert.equal(summarizeToolArgs("bash", { command: "npm  test\n" }), "bash: npm test");
	assert.equal(summarizeToolArgs("read", { path: "/a/b.ts" }), "read: /a/b.ts");
	assert.equal(summarizeToolArgs("read", { file_path: "/c.ts" }), "read: /c.ts");
	assert.equal(summarizeToolArgs("read", { foo: 1, bar: "s" }), "read: s");
	assert.equal(summarizeToolArgs("read", { foo: 1 }), "read");
});

test("snapshot files: write/read/list/remove roundtrip, corrupt → null", () => {
	const root = mkdtempSync("/tmp/pps-snap-");
	try {
		const s = makeState();
		writeSnapshotFile(root, s.render());
		const snap = readSnapshotFile(root, "s1");
		assert.equal(snap?.label, "b");
		assert.deepEqual(listSnapshotSessionIds(root), ["s1"]);
		// corrupt file → null, never crash
		mkdirSync(`${root}/ctl`, { recursive: true });
		writeFileSync(snapshotPath("bad", root), "{not json");
		assert.equal(readSnapshotFile(root, "bad"), null);
		// legacy version → null
		const legacy = JSON.parse(JSON.stringify(snap)) as StatusSnapshot;
		legacy.v = 99;
		legacy.sessionId = "s2";
		writeSnapshotFile(root, legacy);
		assert.equal(readSnapshotFile(root, "s2"), null);
		// remove idempotent
		removeSnapshotFile(root, "s1");
		removeSnapshotFile(root, "s1");
		assert.deepEqual(listSnapshotSessionIds(root).sort(), ["bad", "s2"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("formatTabStatus: three tiers and empty state", () => {
	const now = Date.parse("2026-10-22T01:00:00Z");
	const snap = (over: Partial<StatusSnapshot>): StatusSnapshot => ({
		v: 1,
		sessionId: "x",
		label: "b",
		project: "/p",
		dispatched: true,
		phase: "idle",
		turnCount: 4,
		startedAt: "2026-10-22T00:00:00Z",
		lastEventAt: "2026-10-22T00:50:00Z",
		lastAgentEndAt: null,
		lastTools: [{ tool: "bash", summary: "npm test", at: "2026-10-22T00:50:00Z", ok: true }],
		failStreak: 0,
		apiFailStreak: 0,
		usage: { turns: 4, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 1.5, contextLevel: 0.62 },
		...over,
	});
	const out = formatTabStatus({
		managed: [{ sessionId: "m1", label: "api-up", project: "/api", windowId: "@2", snapshot: snap({ label: "api-up" }), contract: "return" }],
		selfPublished: [{ sessionId: "p1", label: "dev", project: "/dev", snapshot: snap({ dispatched: false, phase: "streaming" }) }],
		unmanagedWindows: [{ windowId: "@9", name: "scratch", project: "/tmp" }],
		now,
	});
	assert.match(out, /Managed tabs:/);
	assert.match(out, /@2 api-up \[return\]/);
	assert.match(out, /idle · 4 turns · age 10m · ctx 62% · \$1\.50/);
	assert.match(out, /Other pi sessions \(self-published, not dispatched\):/);
	assert.match(out, /Unmanaged pi windows \(no snapshot\): @9 scratch/);
	// stale age formatting (hours) + fail marker
	const stale = formatTabStatus({
		managed: [{ sessionId: "m", label: "x", project: "/p", windowId: "@1", snapshot: snap({ lastEventAt: "2026-10-22T00:00:00Z", failStreak: 3 }), contract: "stay" }],
		selfPublished: [],
		unmanagedWindows: [],
		now,
	});
	assert.match(stale, /age 1h/);
	assert.match(stale, /⚠fail×3/);
	// P10：attached 契约标注
	const attached = formatTabStatus({
		managed: [{ sessionId: "a", label: "scratch", project: "/s", windowId: "@7", snapshot: null, contract: "attached" }],
		selfPublished: [],
		unmanagedWindows: [],
		now,
	});
	assert.match(attached, /@7 scratch \[attached\]/);
	// empty
	assert.match(
		formatTabStatus({ managed: [], selfPublished: [], unmanagedWindows: [], now }),
		/No live tabs/,
	);
});

test("sessionIdFromSessionFile：剥时间戳前缀、容无前缀文件名（首验 2026-11-05 修正）", async () => {
	const { sessionIdFromSessionFile } = await import("../snapshot.ts");
	assert.equal(
		sessionIdFromSessionFile("/home/x/sessions/--p--/2026-11-04T16-05-37-648Z_01a1a74f-0af0-74ca-b1af-041d394eee35.jsonl"),
		"01a1a74f-0af0-74ca-b1af-041d394eee35",
	);
	assert.equal(sessionIdFromSessionFile("/home/x/sessions/--p--/plain-id.jsonl"), "plain-id");
});

test("partitionSelfPublished：展示=控制面可达；不可达且超龄快照才 GC（tab_status 去重修复）", () => {
	const now = Date.parse("2026-11-08T12:00:00Z");
	const fresh = new Date(now - 60_000).toISOString();
	const stale = new Date(now - 48 * 3600_000).toISOString();
	const items = [
		{ sessionId: "alive-1", snapshot: { lastEventAt: stale } as never, alive: true },
		{ sessionId: "dead-fresh", snapshot: { lastEventAt: fresh } as never, alive: false },
		{ sessionId: "dead-stale", snapshot: { lastEventAt: stale } as never, alive: false },
		{ sessionId: "dead-nosnap", snapshot: null, alive: false },
	];
	const { display, gcSessionIds } = partitionSelfPublished(items, now);
	assert.deepEqual(display.map((d) => d.sessionId), ["alive-1"]);
	assert.deepEqual(gcSessionIds, ["dead-stale"]);
});
