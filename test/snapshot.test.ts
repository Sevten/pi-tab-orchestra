import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { test } from "node:test";
import {
	SnapshotState,
	listSnapshotSessionIds,
	type SnapshotOpts,
	readSnapshotFile,
	removeSnapshotFile,
	snapshotPath,
	summarizeToolArgs,
	writeSnapshotFile,
	type StatusSnapshot,
} from "../domain/snapshot.ts";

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

test("anomaly-signal-hygiene: gate rejects don't count into failStreak", () => {
	const s = makeState();
	// 纯纪律闸连续拒绝（哪怕 10 次）→ failStreak 保持 0 → 无 err-burst。
	for (let i = 0; i < 10; i++) {
		s.markGateReject();
		s.onToolEnd("bash", "rejected cmd", true);
	}
	assert.equal(s.render().failStreak, 0);

	// 闸拒绝对真实失败透明：混合序列只计真实失败。
	s.markGateReject();
	s.onToolEnd("bash", "gate reject", true); // 被闸剔除，不影响连击
	s.onToolEnd("bash", "real failure 1", true);
	s.markGateReject();
	s.onToolEnd("bash", "gate reject 2", true); // 剔除，不清零
	s.onToolEnd("bash", "real failure 2", true);
	assert.equal(s.render().failStreak, 2); // 只计两次真实失败

	// 残留登记不跨回合泄漏：真实失败在新回合全额计数。
	s.markGateReject(); // 未被 tool_execution_end 消费（如拦截后回合重启）
	s.onTurnStart();
	s.onToolEnd("bash", "real failure", true);
	assert.equal(s.render().failStreak, 3); // 混合段 2 + 新 1，残留登记未吞计数

	// 成功调用照常清零（闸拒绝不改变清零语义）。
	s.onToolEnd("read", "ok", false);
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

// ctx% 现势化（ctx-usage-on-compaction 单，2026-11-29 拍板）
test("snapshot state: setContextPercent refreshes live after compaction (0.95 → 0.18)", () => {
	const s = makeState();
	s.onUsage({ input: 1000, output: 100 }, 95);
	assert.equal(s.render().usage.contextLevel, 0.95);
	assert.equal(s.isDirty(), false); // render cleared
	// 压缩后无新 message_end：tick 侧直接重读现势
	s.setContextPercent(18);
	assert.equal(s.isDirty(), true); // 值变化才置 dirty
	assert.equal(s.render().usage.contextLevel, 0.18);
});

test("snapshot state: setContextPercent no-change tick does not dirty (no write)", () => {
	const s = makeState();
	s.setContextPercent(42);
	s.render();
	assert.equal(s.isDirty(), false);
	s.setContextPercent(42); // 同值：不置 dirty
	assert.equal(s.isDirty(), false);
	s.setContextPercent(null); // null：keep last known，不覆盖不置 dirty
	assert.equal(s.isDirty(), false);
	assert.equal(s.render().usage.contextLevel, 0.42);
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

test("sessionIdFromSessionFile：剥时间戳前缀、容无前缀文件名（首验 2026-11-05 修正）", async () => {
	const { sessionIdFromSessionFile } = await import("../domain/snapshot.ts");
	assert.equal(
		sessionIdFromSessionFile("/home/x/sessions/--p--/2026-11-04T16-05-37-648Z_01a1a74f-0af0-74ca-b1af-041d394eee35.jsonl"),
		"01a1a74f-0af0-74ca-b1af-041d394eee35",
	);
	assert.equal(sessionIdFromSessionFile("/home/x/sessions/--p--/plain-id.jsonl"), "plain-id");
});

/* §15.4 #8 畸形工具连发遥测（2026-11-11 追单）：空壳调用=模型宣布 tool call 未执行即返回 */

test("voidStreak：同工具连续宣布未执行的空壳调用累加，正常执行清零", () => {
	const s = makeState();
	// 三个回合各宣布一次 bash 但从未执行 → 连击 3
	for (let i = 0; i < 3; i++) {
		s.onAssistantToolCalls(["bash"]);
		s.onAssistantToolCalls([]); // 下一批消息结算上一批：bash 仍未执行
	}
	let snap = s.render();
	assert.equal(snap.voidStreak, 3);
	assert.equal(snap.lastVoidTool, "bash");
	// 不同工具重新起计
	s.onAssistantToolCalls(["read"]);
	s.onAssistantToolCalls([]);
	snap = s.render();
	assert.equal(snap.voidStreak, 1);
	assert.equal(snap.lastVoidTool, "read");
	// 正常执行 → 清零
	s.onToolStart("read", "读文件");
	s.onAssistantToolCalls([]);
	snap = s.render();
	assert.equal(snap.voidStreak, 0);
	assert.equal(snap.lastVoidTool, undefined);
});

test("voidStreak：宣布后正常执行不计空壳（畸形=未执行即返回，与 err-burst 区分）", () => {
	const s = makeState();
	s.onAssistantToolCalls(["bash"]);
	s.onToolStart("bash", "ls"); // 宣布的 call 进入执行
	s.onToolEnd("bash", "ls", false);
	s.onAssistantToolCalls([]); // 结算：bash 已执行 → 不计空壳
	assert.equal(s.render().voidStreak, 0);
});

test("expectedSilence：declareExpectedSilence 写快照；续报重置 declaredAt；非法分钟忽略", () => {
	const s = makeState();
	assert.equal(s.render().expectedSilence, undefined);
	s.declareExpectedSilence(40, "2026-11-12T10:00:00Z");
	assert.deepEqual(s.render().expectedSilence, { minutes: 40, declaredAt: "2026-11-12T10:00:00Z" });
	// 续报：declaredAt 重置（watchdog 按此判到期）
	s.declareExpectedSilence(60, "2026-11-12T10:30:00Z");
	assert.deepEqual(s.render().expectedSilence, { minutes: 60, declaredAt: "2026-11-12T10:30:00Z" });
	// 非法：不覆盖现有申报
	s.declareExpectedSilence(0, "2026-11-12T11:00:00Z");
	s.declareExpectedSilence(-5, "2026-11-12T11:00:00Z");
	assert.deepEqual(s.render().expectedSilence, { minutes: 60, declaredAt: "2026-11-12T10:30:00Z" });
});
