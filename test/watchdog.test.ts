import assert from "node:assert/strict";
import { test } from "node:test";
import {
	annotateEvent,
	appendEvents,
	evaluateSignals,
	evaluateOutStuckSignals,
	findOriginInEntries,
	formatAlert,
	pruneAndFilter,
	resolveThresholds,
	emptyWatchdogState,
	signalKey,
	type OutStuckView,
	type SnapshotView,
	type WatchSignal,
} from "../watchdog-core.ts";

const NOW = Date.parse("2026-01-10T12:00:00Z");
const min = (n: number) => new Date(NOW - n * 60000).toISOString();
const TH = {
	questionMin: 30,
	turnHungMin: 20,
	ageOverMin: 120,
	turnsMax: 80,
	ctxNearCompactPercent: 85,
	cmdMin: 10,
	overdueMin: 60,
	errBurst: 3,
	cooldownMin: 60,
	globalCooldownMin: 5,
	debtQuestionMin: 30,
	receiptUnhandledMin: 1440,
	deliveryWakeIdleMin: 10,
	outStuckMin: 30,
	toolVoidBurstMax: 3,
};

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
	assert.equal(resolveThresholds({ PI_PPS_WD_OVERDUE_MIN: "90" }).overdueMin, 90);
	assert.equal(resolveThresholds({ PI_PPS_WD_ERR_BURST: "5" }).errBurst, 5);
	assert.equal(resolveThresholds({ PI_PPS_WD_OUT_STUCK_MIN: "45" }).outStuckMin, 45);
	assert.equal(resolveThresholds({ PI_PPS_WD_TOOL_VOID_MAX: "4" }).toolVoidBurstMax, 4);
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

test("信号②相位分工：回合内（非空闲）整体无事件报 turn-hung；idle/未派遣/未超阈不告警（§15：silent-idle 随 idle 快速自退退役）", () => {
	const signals = evaluateSignals(
		[],
		[
			snap({ sessionId: "t1", lastEventAt: min(50), turns: 12 }), // 回合内静默 50min ≥ 20
			snap({ sessionId: "t2", lastEventAt: min(10) }), // 未超阈
			snap({ sessionId: "t3", dispatched: false, lastEventAt: min(500) }), // 非派遣
			snap({ sessionId: "t4", phase: "idle", lastEventAt: min(500) }), // idle：正常态，不告警
		],
		TH,
		NOW,
	);
	assert.deepEqual(
		signals.map((s) => `${s.tabSessionId}:${s.kind}`).sort(),
		["t1:turn-hung"],
	);
	assert.match(signals[0].detail, /第 12 轮/);
});

test("§15 新阈值规则：age-overlong / turns-overmany / ctx-near-compact（告警带轮次坐标）；阈内不报", () => {
	const signals = evaluateSignals(
		[],
		[
			snap({ sessionId: "t1", startedAt: min(130), turns: 85, ctxPercent: 0.9, lastEventAt: min(1) }),
			snap({ sessionId: "t2", startedAt: min(30), turns: 5, ctxPercent: 0.4, lastEventAt: min(1) }), // 全部阈内
		],
		TH,
		NOW,
	);
	const kinds = signals.filter((s) => s.tabSessionId === "t1").map((s) => s.kind).sort();
	assert.deepEqual(kinds, ["age-overlong", "ctx-near-compact", "turns-overmany"]);
	const age = signals.find((s) => s.kind === "age-overlong")!;
	assert.match(age.detail, /运行龄已达 130 分钟/);
	assert.match(age.detail, /第 85 轮/);
	assert.equal(signals.filter((s) => s.tabSessionId === "t2").length, 0);
});

test("err-burst 分类（§15 订正）：供应商类命中标注可 tab_remodel；逻辑失败不标", () => {
	const signals = evaluateSignals(
		[],
		[
			snap({ sessionId: "t1", failStreak: 3, lastError: { message: "429 rate limited", at: min(1) }, lastEventAt: min(1) }),
			snap({ sessionId: "t2", failStreak: 3, lastError: { message: "TypeError: x is not a function", at: min(1) }, lastEventAt: min(1) }),
		],
		TH,
		NOW,
	);
	assert.equal(signals.length, 2);
	const vendor = signals.find((s) => s.tabSessionId === "t1")!;
	assert.match(vendor.detail, /可 tab_remodel/);
	const logic = signals.find((s) => s.tabSessionId === "t2")!;
	assert.ok(!/tab_remodel/.test(logic.detail));
});

test("信号④：overdue——台账 running 超时未回执；reported/exited/阈值内不报", () => {
	const signals = evaluateSignals(
		[
			{
				originSessionId: "origin-1",
				updatedAt: min(5),
				tabs: {
					"slow-1": { label: "slow-1", project: "p", status: "running", lastAt: min(90) }, // 90 ≥ 60
					"ok-1": { label: "ok-1", project: "p", status: "running", lastAt: min(10) }, // 阈值内
					"done-1": { label: "done-1", project: "p", status: "reported", lastAt: min(300) }, // 已回执
					"gone-1": { label: "gone-1", project: "p", status: "exited", lastAt: min(300) }, // 已自退
				},
			},
		],
		[],
		TH,
		NOW,
	);
	assert.equal(signals.length, 1);
	assert.equal(signals[0].kind, "overdue");
	assert.equal(signals[0].originSessionId, "origin-1");
	assert.equal(signals[0].tabLabel, "slow-1");
	assert.match(signals[0].detail, /无回执无自退/);
});

test("信号⑥：err-burst——failStreak ≥ N；旧快照缺字段按 0 不误报", () => {
	const signals = evaluateSignals(
		[],
		[
			snap({ sessionId: "t1", failStreak: 3, lastEventAt: min(1) }),
			snap({ sessionId: "t2", failStreak: 2, lastEventAt: min(1) }), // 未达阈值
			snap({ sessionId: "t3", lastEventAt: min(1) }), // 旧快照无 failStreak
		],
		TH,
		NOW,
	);
	assert.equal(signals.length, 1);
	assert.equal(signals[0].kind, "err-burst");
	assert.equal(signals[0].tabSessionId, "t1");
});

test("信号⑥b（补录四③）：provider-error 后备——apiFailStreak ≥ N 且未自投才报；带 errorMailedAt 同 episode 跳过", () => {
	const signals = evaluateSignals(
		[],
		[
			snap({ sessionId: "t1", apiFailStreak: 4, lastError: { message: "429 quota exceeded", at: min(2) }, lastEventAt: min(1) }),
			snap({ sessionId: "t2", apiFailStreak: 4, errorMailedAt: min(1), lastError: { message: "429", at: min(2) }, lastEventAt: min(1) }), // tab 已带话：跳过
			snap({ sessionId: "t3", apiFailStreak: 1, lastError: { message: "429", at: min(2) }, lastEventAt: min(1) }), // 未达阈值
			snap({ sessionId: "t4", apiFailStreak: 5, lastEventAt: min(1) }), // 无错误原文：不误报
		],
		TH,
		NOW,
	);
	assert.equal(signals.length, 1);
	assert.equal(signals[0].kind, "provider-error");
	assert.equal(signals[0].tabSessionId, "t1");
	assert.match(signals[0].detail, /连续 4 个错误回合.*429 quota exceeded/);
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
	const first = pruneAndFilter(state, [mk("turn-hung"), mk("long-command")], 60 * 60000, NOW);
	assert.equal(first.alerts.length, 2);
	state = first.state;
	const again = pruneAndFilter(state, [mk("turn-hung"), mk("long-command")], 60 * 60000, NOW + 30 * 60000);
	assert.equal(again.alerts.length, 0); // 冷却窗内：零打扰
	const later = pruneAndFilter(again.state, [mk("turn-hung")], 60 * 60000, NOW + 61 * 60000);
	assert.equal(later.alerts.length, 1); // 过窗再报
	// 不同 tab 的同信号不受冷却影响
	const otherTab = pruneAndFilter(state, [{ ...mk("turn-hung"), tabSessionId: "t2", tabLabel: "web-2" }], 60 * 60000, NOW + 5 * 60000);
	assert.equal(otherTab.alerts.length, 1);
	assert.ok(signalKey(mk("turn-hung")).startsWith("turn-hung:o1:"));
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

test("全局冷却闸（护栏 18）：全局静默窗内整批压下，过窗恢复；关掉则不启用", () => {
	const mk = (): WatchSignal => ({
		kind: "turn-hung",
		originSessionId: "o1",
		tabSessionId: "t1",
		tabLabel: "api-1",
		tabProject: "api",
		detail: "x",
		at: min(99),
	});
	const first = pruneAndFilter(emptyWatchdogState(), [mk()], 60 * 60000, NOW, 5 * 60000);
	assert.equal(first.alerts.length, 1);
	// 全局窗内：另一个新 tab 的新信号也压下（不更新 per-signal 时间戳）
	const blocked = pruneAndFilter(
		first.state,
		[{ ...mk(), tabSessionId: "t9", tabLabel: "web-9" }],
		60 * 60000,
		NOW + 3 * 60000,
		5 * 60000,
	);
	assert.equal(blocked.alerts.length, 0);
	// 过全局窗后恢复（且 per-signal 冷却未被提前消耗）
	const later = pruneAndFilter(
		blocked.state,
		[{ ...mk(), tabSessionId: "t9", tabLabel: "web-9" }],
		60 * 60000,
		NOW + 6 * 60000,
		5 * 60000,
	);
	assert.equal(later.alerts.length, 1);
});

test("formatAlert：多信号合并一封、含处置免责", () => {
	const text = formatAlert("proj", [
		{ kind: "turn-hung", originSessionId: "o", tabSessionId: "t", tabLabel: "a", tabProject: "p", detail: "回合内 50 分钟无事件", at: "" },
		{ kind: "long-command", originSessionId: "o", tabSessionId: "t", tabLabel: "a", tabProject: "p", detail: "命令 12 分钟", at: "" },
	]);
	assert.match(text, /2 个异常信号/);
	assert.match(text, /\[turn-hung\] 回合内 50 分钟无事件/);
	assert.match(text, /\[long-command\] 命令 12 分钟/);
	assert.match(text, /未做任何处置/);
	assert.match(text, /watchdog_events 工具/);
});

test("反馈记录：appendEvents 带 id 入账；annotate 幂等且可改判", () => {
	const sig: WatchSignal = {
		kind: "turn-hung",
		originSessionId: "o1",
		tabSessionId: "t1",
		tabLabel: "a",
		tabProject: "p",
		detail: "静默 50 分钟",
		at: min(50),
	};
	const { events, created } = appendEvents([], [sig], (i) => `wd-1-${i}`);
	assert.equal(created.length, 1);
	assert.equal(created[0].id, "wd-1-0");
	assert.equal(events.length, 1);
	assert.equal(events[0].verdict, undefined);
	const marked = annotateEvent(events, "wd-1-0", "real", "2026-01-10T13:00:00Z");
	assert.equal(marked[0].verdict, "real");
	assert.equal(marked[0].verdictAt, "2026-01-10T13:00:00Z");
	// 幂等：同值重标不变（引用相等）
	assert.equal(annotateEvent(marked, "wd-1-0", "real"), marked);
	// 改判更新 verdictAt
	const flipped = annotateEvent(marked, "wd-1-0", "false-alarm", "2026-01-10T14:00:00Z");
	assert.equal(flipped[0].verdict, "false-alarm");
	// 容量上限：只保留最新 maxEvents 条
	const many = Array.from({ length: 205 }, (_, i) => ({ ...sig, at: min(i) }));
	const capped = appendEvents([], many, (i) => `wd-x-${i}`, 200);
	assert.equal(capped.events.length, 200);
});

/* §15.4 #9 出向超时（2026-11-11 追单）：下行投递后未被领取/消费超阈告警 */

test("出向超时：队列下行龄 ≥ N → 告警（带 id 坐标）；< N 或时钟异常不告警", () => {
	const th = { ...TH, outStuckMin: 30 };
	const now = Date.parse("2026-11-11T12:00:00Z");
	const mk = (id: string, at: string): OutStuckView => ({
		id,
		toSessionId: "tab-1",
		toLabel: "api-1",
		queuedAt: at,
		originSessionId: "origin-1",
	});
	const signals = evaluateOutStuckSignals(
		[mk("dl-a", "2026-11-11T11:00:00Z"), mk("dl-b", "2026-11-11T11:50:00Z")],
		th,
		now,
	);
	assert.equal(signals.length, 1, "只有龄 ≥ 30 分钟的下行告警");
	assert.equal(signals[0].kind, "out-stuck");
	assert.equal(signals[0].originSessionId, "origin-1");
	assert.ok(signals[0].detail.includes("dl-a"), "告警带投递 id 坐标（tab_history 直达）");
	assert.ok(signals[0].detail.includes("api-1"));
	// 乱钟/缺时间：跳过不虚报
	assert.equal(evaluateOutStuckSignals([mk("dl-x", "not-a-time")], th, now).length, 0);
});

test("出向超时：scanStuckDownlinks 只收队列里未决下行（消费即删的传输层事实）", async () => {
	const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = join(tmpdir(), `pps-wd-outstuck-${Date.now()}`);
	const mbox = join(root, "mailbox");
	mkdirSync(mbox, { recursive: true });
	writeFileSync(
		join(mbox, "dl-tab-1-abc.json"),
		JSON.stringify({ id: "tab-1-abc", kind: "downlink", targetSessionId: "tab-1", sender: { label: "steward", project: "s", sessionId: "origin-9" }, text: "任务", at: "2026-11-11T10:00:00Z" }),
	);
	writeFileSync(join(mbox, "ordinary-mail.json"), JSON.stringify({ id: "x", kind: "delivery" }));
	const { scanStuckDownlinks } = await import("../watchdog.ts");
	const views = scanStuckDownlinks(mbox, root);
	assert.equal(views.length, 1);
	assert.equal(views[0].id, "tab-1-abc");
	assert.equal(views[0].originSessionId, "origin-9", "sender.sessionId 供 origin 地址");
	assert.equal(views[0].toLabel, undefined, "registry 无登记 → label 缺省");
	// sender 无 sessionId 且 registry 无映射 → 不虚报
	writeFileSync(
		join(mbox, "dl-tab-2-def.json"),
		JSON.stringify({ id: "tab-2-def", kind: "downlink", targetSessionId: "tab-2", sender: { label: "s", project: "s" }, text: "x", at: "2026-11-11T10:00:00Z" }),
	);
	assert.equal(scanStuckDownlinks(mbox, root).filter((v) => v.toSessionId === "tab-2").length, 0, "无收件地址不建候选");
	rmSync(root, { recursive: true, force: true });

});

test("畸形工具连发：voidStreak ≥ N → tool-void-burst 告警（与 err-burst 判据区分）", () => {
	const th = { ...TH, toolVoidBurstMax: 3 };
	const signals = evaluateSignals([], [snap({ voidStreak: 3, lastVoidTool: "bash", failStreak: 0 })], th, 0);
	const voidSig = signals.filter((s) => s.kind === "tool-void-burst");
	assert.equal(voidSig.length, 1);
	assert.ok(voidSig[0].detail.includes("bash"));
	assert.ok(voidSig[0].detail.includes("3"));
	assert.equal(signals.filter((s) => s.kind === "err-burst").length, 0, "无执行失败不误报 err-burst");
	// 未达阈不告警
	assert.equal(evaluateSignals([], [snap({ voidStreak: 2, lastVoidTool: "bash" })], th, 0).filter((s) => s.kind === "tool-void-burst").length, 0);
});
