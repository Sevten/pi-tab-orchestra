import assert from "node:assert/strict";
import { test } from "node:test";
import {
	evaluateSignals,
	findOriginInEntries,
	formatAlert,
	pruneAndFilter,
	resolveThresholds,
	emptyWatchdogState,
	signalKey,
	type SnapshotView,
	type WatchSignal,
} from "../watchdog-core.ts";

const NOW = Date.parse("2026-01-10T12:00:00Z");
const min = (n: number) => new Date(NOW - n * 60000).toISOString();
const TH = { questionMin: 30, silentMin: 45, cmdMin: 10, cooldownMin: 60 };

function snap(over: Partial<SnapshotView>): SnapshotView {
	return {
		sessionId: "tab-1",
		label: "api-1",
		project: "api",
		dispatched: true,
		phase: "streaming",
		lastEventAt: min(1),
		...over,
	};
}

test("阈值 env 覆盖 + 非法回退默认", () => {
	assert.deepEqual(resolveThresholds({}), TH);
	assert.equal(resolveThresholds({ PI_PPS_WD_CMD_MIN: "20" }).cmdMin, 20);
	assert.equal(resolveThresholds({ PI_PPS_WD_CMD_MIN: "-3" }).cmdMin, 10);
	assert.equal(resolveThresholds({ PI_PPS_WD_CMD_MIN: "abc" }).cmdMin, 10);
});

test("信号①：台账挂起未答问题超时 → 告警，origin=台账文件名", () => {
	const signals = evaluateSignals(
		[
			{
				originSessionId: "origin-1",
				updatedAt: min(5),
				tabs: { "q-1": { label: "q-1", project: "qa", pendingQuestions: 2, lastAt: min(40) } },
			},
		],
		[],
		TH,
		NOW,
	);
	assert.equal(signals.length, 1);
	assert.equal(signals[0].kind, "unanswered-question");
	assert.equal(signals[0].originSessionId, "origin-1");
	assert.match(signals[0].detail, /2 条挂起未答/);
});

test("信号①：未超阈 / 已自退 / 零未答 不告警", () => {
	const signals = evaluateSignals(
		[
			{
				originSessionId: "origin-1",
				updatedAt: min(5),
				tabs: {
					"fresh-1": { label: "fresh-1", project: "q", pendingQuestions: 1, lastAt: min(10) }, // 未超阈
					"gone-1": { label: "gone-1", project: "q", status: "exited", pendingQuestions: 1, lastAt: min(120) }, // 自退撤销
					"ok-1": { label: "ok-1", project: "q", pendingQuestions: 0, lastAt: min(120) }, // 无未答
				},
			},
		],
		[],
		TH,
		NOW,
	);
	assert.equal(signals.length, 0);
});

test("信号②：dispatched 静默超阈告警；未派遣/未超阈/非 dispatched 不告警", () => {
	const signals = evaluateSignals(
		[],
		[
			snap({ sessionId: "t1", lastEventAt: min(50) }), // 静默 50min ≥ 45
			snap({ sessionId: "t2", lastEventAt: min(10) }), // 未超阈
			snap({ sessionId: "t3", dispatched: false, lastEventAt: min(500) }), // 非派遣
		],
		TH,
		NOW,
	);
	assert.equal(signals.length, 1);
	assert.equal(signals[0].kind, "silent");
	assert.equal(signals[0].tabSessionId, "t1");
});

test("信号③：currentTool 超阈告警；旧快照缺字段跳过（兼容）", () => {
	const signals = evaluateSignals(
		[],
		[
			snap({ sessionId: "t1", currentTool: { tool: "bash", summary: "npm build", startedAt: min(12) } }), // 12min ≥ 10
			snap({ sessionId: "t2", currentTool: { tool: "bash", summary: "ls", startedAt: min(2) } }), // 未超阈
			snap({ sessionId: "t3" }), // 旧快照：无 currentTool 字段 → 信号不可得
		],
		TH,
		NOW,
	);
	assert.equal(signals.length, 1);
	assert.equal(signals[0].kind, "long-command");
	assert.equal(signals[0].tabSessionId, "t1");
	assert.match(signals[0].detail, /npm build/);
});

test("冷却去重：同信号冷却窗内只报一次，过窗再报；不同信号互不影响", () => {
	let state = emptyWatchdogState();
	const mk = (kind: string): WatchSignal => ({
		kind: kind as WatchSignal["kind"],
		originSessionId: "o1",
		tabSessionId: "t1",
		tabLabel: "api-1",
		tabProject: "api",
		detail: "x",
		at: min(99),
	});
	const first = pruneAndFilter(state, [mk("silent"), mk("long-command")], 60 * 60000, NOW);
	assert.equal(first.alerts.length, 2);
	state = first.state;
	const again = pruneAndFilter(state, [mk("silent"), mk("long-command")], 60 * 60000, NOW + 30 * 60000);
	assert.equal(again.alerts.length, 0); // 冷却窗内：零打扰
	const later = pruneAndFilter(again.state, [mk("silent")], 60 * 60000, NOW + 61 * 60000);
	assert.equal(later.alerts.length, 1); // 过窗再报
	// 不同 tab 的同信号不受冷却影响
	const otherTab = pruneAndFilter(state, [{ ...mk("silent"), tabSessionId: "t2", tabLabel: "web-2" }], 60 * 60000, NOW + 5 * 60000);
	assert.equal(otherTab.alerts.length, 1);
	assert.ok(signalKey(mk("silent")).startsWith("silent:o1:"));
});

test("findOriginInEntries：取最近 enter 面包屑；无面包屑返回 null", () => {
	const entries = [
		{ type: "message", message: { role: "user", content: "hi" } },
		{ type: "custom", customType: "project-switch-enter", data: { from: { sessionId: "old-origin" }, at: min(500) } },
		{ type: "custom", customType: "project-switch-enter", data: { from: { sessionId: "new-origin" }, at: min(10) } },
	];
	assert.equal(findOriginInEntries(entries)?.originSessionId, "new-origin");
	assert.equal(findOriginInEntries([{ type: "message" }]), null);
	assert.equal(findOriginInEntries([]), null);
});

test("formatAlert：多信号合并一封、含处置免责", () => {
	const text = formatAlert("proj", [
		{ kind: "silent", originSessionId: "o", tabSessionId: "t", tabLabel: "a", tabProject: "p", detail: "静默 50 分钟", at: "" },
		{ kind: "long-command", originSessionId: "o", tabSessionId: "t", tabLabel: "a", tabProject: "p", detail: "命令 12 分钟", at: "" },
	]);
	assert.match(text, /2 个异常信号/);
	assert.match(text, /\[silent\] 静默 50 分钟/);
	assert.match(text, /\[long-command\] 命令 12 分钟/);
	assert.match(text, /未做任何处置/);
});
