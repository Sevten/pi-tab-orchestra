import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyInjection, steerReceiptText, SNAPSHOT_FRESH_MS } from "../domain/steer-visibility.ts";
import type { StatusSnapshot } from "../domain/snapshot.ts";

const NOW = Date.parse("2026-11-24T06:00:00.000Z");

function snap(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
	return {
		v: 1,
		sessionId: "w1",
		label: "worker",
		project: "/p",
		dispatched: true,
		phase: "running",
		turnCount: 3,
		startedAt: "2026-11-24T05:00:00.000Z",
		lastEventAt: "2026-11-24T05:59:55.000Z",
		lastTools: [],
		failStreak: 0,
		voidStreak: 0,
		apiFailStreak: 0,
		usage: { turns: 3, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 },
		...overrides,
	} as StatusSnapshot;
}

test("两态判定：回合内空闲（快照新鲜、无 currentTool）= injected", () => {
	const v = classifyInjection(snap(), NOW);
	assert.equal(v.state, "injected");
	assert.equal(v.currentTool, undefined);
});

test("两态判定：在跑工具调用（currentTool 在场）= queued，并带调用摘要", () => {
	const v = classifyInjection(
		snap({ currentTool: { tool: "bash", summary: "bash: sleep 1500", startedAt: "2026-11-24T05:40:00.000Z" } }),
		NOW,
	);
	assert.equal(v.state, "queued");
	assert.equal(v.currentTool?.tool, "bash");
	assert.equal(v.currentTool?.startedAt, "2026-11-24T05:40:00.000Z");
});

test("unknown：快照缺 / lastEventAt 过期 / 畸形——不虚构分级", () => {
	assert.equal(classifyInjection(null, NOW).state, "unknown");
	assert.equal(classifyInjection(undefined, NOW).state, "unknown");
	const stale = snap({ lastEventAt: "2026-11-24T05:00:00.000Z" }); // 距今 1h > 阈值
	assert.equal(classifyInjection(stale, NOW).state, "unknown");
	const bad = snap({ lastEventAt: "not-a-date" });
	assert.equal(classifyInjection(bad, NOW).state, "unknown");
	// 快照边界：5s 前刷新仍在阈值内 = fresh
	const edge = snap({ lastEventAt: "2026-11-24T05:59:55.000Z" });
	assert.equal(classifyInjection(edge, NOW).state, "injected");
	// 恰好阈内（10s 整，> 判定不含等号）仍 fresh
	const atLimit = snap({ lastEventAt: "2026-11-24T05:59:50.000Z" });
	assert.equal(classifyInjection(atLimit, NOW).state, "injected");
	// 超阈 1ms 即过期
	assert.equal(classifyInjection(atLimit, NOW + 1).state, "unknown");
	// currentTool startedAt 畸形 = 视为无在跑（injected 而非 queued）
	const weird = snap({ currentTool: { tool: "x", summary: "", startedAt: "junk" } });
	assert.equal(classifyInjection(weird, NOW).state, "injected");
});

test("回执文案：injected 无乐观单义措辞；queued 注明等待时机与勿误诊", () => {
	const inj = steerReceiptText("w1", classifyInjection(snap(), NOW), NOW);
	assert.match(inj, /injected/);
	assert.doesNotMatch(inj, /delivered into its current turn/);

	const queued = steerReceiptText(
		"w1",
		classifyInjection(snap({ currentTool: { tool: "bash", summary: "", startedAt: "2026-11-24T05:40:00.000Z" } }), NOW),
		NOW,
	);
	assert.match(queued, /queued/);
	assert.match(queued, /bash/);
	assert.match(queued, /will be injected when the current call ends/);
	assert.doesNotMatch(queued, /delivered into its current turn/);

	const unknown = steerReceiptText("w1", { state: "unknown" }, NOW);
	assert.match(unknown, /unverified/);
	assert.doesNotMatch(unknown, /delivered into its current turn/);
});
