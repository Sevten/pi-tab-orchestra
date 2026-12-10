import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	annotateEvent,
	annotateEventsByIds,
	annotatePendingByKind,
	resolveTurnHungThreshold,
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
} from "../domain/watchdog-core.ts";

const NOW = Date.parse("2026-01-10T12:00:00Z");
const min = (n: number) => new Date(NOW - n * 60000).toISOString();
const TH = {
	turnHungMin: 20,
	errBurst: 3,
	cooldownMin: 60,
	globalCooldownMin: 5,
	outStuckMin: 30,
	toolVoidBurstMax: 3,
	silenceGraceMin: 10,
	silenceMaxMin: 120,
	toolLoopExactMin: 8, toolLoopRepeatMin: 5,
	outputRepetitionMin: 10,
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

test("阈值 env 覆盖 + 非法回退默认（纯异常五信号收缩后）", () => {
	assert.deepEqual(resolveThresholds({}), TH);
	assert.equal(resolveThresholds({ PI_PPS_WD_TURN_HUNG_MIN: "25" }).turnHungMin, 25);
	assert.equal(resolveThresholds({ PI_PPS_WD_TURN_HUNG_MIN: "-3" }).turnHungMin, 20);
	assert.equal(resolveThresholds({ PI_PPS_WD_ERR_BURST: "5" }).errBurst, 5);
	assert.equal(resolveThresholds({ PI_PPS_WD_OUT_STUCK_MIN: "45" }).outStuckMin, 45);
	assert.equal(resolveThresholds({ PI_PPS_WD_TOOL_VOID_MAX: "4" }).toolVoidBurstMax, 4);
});

/** 收缩标记：以下信号已移入看板信息层（2026-11-11 拍板），相关用例随规则删除。 */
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
	assert.match(signals[0].detail, /第 12 步/);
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
	const first = pruneAndFilter(state, [mk("turn-hung"), mk("err-burst")], 60 * 60000, NOW);
	assert.equal(first.alerts.length, 2);
	state = first.state;
	const again = pruneAndFilter(state, [mk("turn-hung"), mk("err-burst")], 60 * 60000, NOW + 30 * 60000);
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
		{ kind: "err-burst", originSessionId: "o", tabSessionId: "t", tabLabel: "a", tabProject: "p", detail: "连续 3 个错误回合", at: "" },
	]);
	assert.match(text, /2 个异常信号/);
	assert.match(text, /\[turn-hung\] 回合内 50 分钟无事件/);
	assert.match(text, /\[err-burst\] 连续 3 个错误回合/);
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

test("批量标注：annotateEventsByIds 逐条幂等回显，不伤无关条目", () => {
	const sig = (kind: WatchSignal["kind"], label: string): WatchSignal => ({
		kind,
		originSessionId: "o1",
		tabSessionId: "t1",
		tabLabel: label,
		tabProject: "p",
		detail: "d",
		at: min(10),
	});
	const { events } = appendEvents(
		[],
		[sig("err-burst", "a"), sig("turn-hung", "b"), sig("err-burst", "c")],
		(i) => `wd-b-${i}`,
	);
	const { events: next, results } = annotateEventsByIds(
		events,
		["wd-b-0", "wd-b-1", "wd-b-missing"],
		"false-alarm",
		"2026-01-10T13:00:00Z",
	);
	assert.deepEqual(results, [
		{ id: "wd-b-0", status: "annotated" },
		{ id: "wd-b-1", status: "annotated" },
		{ id: "wd-b-missing", status: "not-found" },
	]);
	assert.equal(next[0].verdict, "false-alarm");
	assert.equal(next[1].verdict, "false-alarm");
	assert.equal(next[2].verdict, undefined); // 未在列表内，不伤
	// 幂等：重复调用同 id 同 verdict → already，引用不变
	const again = annotateEventsByIds(next, ["wd-b-0"], "false-alarm");
	assert.deepEqual(again.results, [{ id: "wd-b-0", status: "already" }]);
	assert.equal(again.events, next);
});

test("批量标注：annotatePendingByKind 只动该 kind 的 pending，不覆盖已有判定", () => {
	const sig = (kind: WatchSignal["kind"], label: string): WatchSignal => ({
		kind,
		originSessionId: "o1",
		tabSessionId: "t1",
		tabLabel: label,
		tabProject: "p",
		detail: "d",
		at: min(10),
	});
	const { events } = appendEvents(
		[],
		[sig("err-burst", "a"), sig("err-burst", "b"), sig("turn-hung", "c")],
		(i) => `wd-k-${i}`,
	);
	// 预标 wd-k-1 为 real（改判需走显式 id，kind 批量不得覆盖）
	const pre = annotateEventsByIds(events, ["wd-k-1"], "real", "2026-01-10T12:30:00Z").events;
	const { events: next, annotated } = annotatePendingByKind(
		pre,
		"err-burst",
		"false-alarm",
		"2026-01-10T13:00:00Z",
	);
	assert.deepEqual(annotated, ["wd-k-0"]); // 只有 pending 的 err-burst
	assert.equal(next[0].verdict, "false-alarm");
	assert.equal(next[1].verdict, "real"); // 已标注，保持不动
	assert.equal(next[2].verdict, undefined); // kind 不同，不动
	// 幂等：再跑一次无 pending → 原引用返回
	const again = annotatePendingByKind(next, "err-burst", "false-alarm");
	assert.deepEqual(again.annotated, []);
	assert.equal(again.events, next);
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

/* out-stuck 假阳性修复（2026-11-24 追加任务 A）：收方相位检查三态 */

test("out-stuck 收方相位：回合内且健康不告警（正常排队，收工后被领）", () => {
	const th = { ...TH, outStuckMin: 30, turnHungMin: 20 };
	const now = Date.parse("2026-11-24T12:00:00Z");
	const mk = (id: string, at: string): OutStuckView => ({
		id, toSessionId: "tab-1", toLabel: "api-1", queuedAt: at, originSessionId: "origin-1",
	});
	// 收方 streaming、最近事件 5 分钟前（远小于 turn-hung 阈）→ 健康豁免
	const sigs = evaluateOutStuckSignals(
		[mk("dl-a2", "2026-11-24T11:20:00Z")], th, now,
		[{ sessionId: "tab-1", phase: "streaming", lastEventAt: "2026-11-24T11:55:00Z" }],
	);
	assert.equal(sigs.length, 0, "回合内健康长跑时排队信不告警");
});

test("out-stuck 收方相位：空闲且信龄超阈 → 告警（真 out-stuck）", () => {
	const th = { ...TH, outStuckMin: 30 };
	const now = Date.parse("2026-11-24T12:00:00Z");
	const sigs = evaluateOutStuckSignals(
		[{ id: "dl-b", toSessionId: "tab-2", toLabel: "api-2", queuedAt: "2026-11-24T11:00:00Z", originSessionId: "origin-1" }],
		th, now,
		[{ sessionId: "tab-2", phase: "idle", lastEventAt: "2026-11-24T11:00:00Z" }],
	);
	assert.equal(sigs.length, 1, "空闲收方 + 信龄超阈 = 真 out-stuck（claim 轮询坏/信件路径错）");
	assert.equal(sigs[0]!.kind, "out-stuck");
});

test("out-stuck 收方相位：已退/无快照 → 维持告警（未知·xxx 口径）", () => {
	const th = { ...TH, outStuckMin: 30 };
	const now = Date.parse("2026-11-24T12:00:00Z");
	const view = { id: "dl-c", toSessionId: "tab-dead", queuedAt: "2026-11-24T11:00:00Z", originSessionId: "origin-1" };
	assert.equal(evaluateOutStuckSignals([view], th, now, []).length, 1);
	assert.equal(evaluateOutStuckSignals([view], th, now).length, 1, "不传 receivers = 旧行为");
});

test("out-stuck 边界：回合内但事件停超 turn-hung 阈 → 不豁免（收方可能挂死，照报）", () => {
	const th = { ...TH, outStuckMin: 30, turnHungMin: 20 };
	const now = Date.parse("2026-11-24T12:00:00Z");
	const view = { id: "dl-d", toSessionId: "tab-4", toLabel: "api-4", queuedAt: "2026-11-24T11:20:00Z", originSessionId: "origin-1" };
	const sigs = evaluateOutStuckSignals(
		[view], th, now,
		[{ sessionId: "tab-4", phase: "streaming", lastEventAt: "2026-11-24T11:35:00Z" }],
	);
	assert.equal(sigs.length, 1, "turn-hung 判挂死的收方不按健康豁免");
});

test("out-stuck 边界：收方刚收工领信 → 队列已清不再触发（传输层事实不变）", () => {
	const th = { ...TH, outStuckMin: 30 };
	const now = Date.parse("2026-11-24T12:00:00Z");
	// 信被领走即从队列消失（downlink 消费即删），scanStuckDownlinks 无此条 → 无信号；
	// 这里直接断言空队列零信号（与既有 scanStuckDownlinks 用例互补）。
	assert.equal(evaluateOutStuckSignals([], th, now, [{ sessionId: "t", phase: "idle" }]).length, 0);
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
	const { scanStuckDownlinks } = await import("../watchdog/watchdog.ts");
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

/* 第 3 单：预期沉默期预报——三态 + 上限 + 事件留痕 */

test("预期沉默期①：预报有效且未超（预报+grace）→ 不报 turn-hung（基线 20min 本会误触）", () => {
	// 无预报：静默 25min ≥ 20 → 报；有 40min 预报：阈值 50 → 不报
	const noSil = evaluateSignals([], [snap({ sessionId: "t1", lastEventAt: min(25) })], TH, NOW);
	assert.deepEqual(noSil.map((s) => s.kind), ["turn-hung"]);
	const withSil = evaluateSignals(
		[],
		[snap({ sessionId: "t1", lastEventAt: min(25), expectedSilence: { minutes: 40, declaredAt: min(26) } })],
		TH,
		NOW,
	);
	assert.deepEqual(withSil, []);
	// 静默 49min（< 40+10 grace）仍不报
	const stillQuiet = evaluateSignals(
		[],
		[snap({ sessionId: "t1", lastEventAt: min(49), expectedSilence: { minutes: 40, declaredAt: min(5) } })],
		TH,
		NOW,
	);
	assert.deepEqual(stillQuiet, []);
});

test("预期沉默期②：超预报沉默（≥ 预报+grace）→ 才报，且事件留痕可辨", () => {
	const signals = evaluateSignals(
		[],
		[snap({ sessionId: "t1", lastEventAt: min(55), expectedSilence: { minutes: 40, declaredAt: min(5) } })],
		TH,
		NOW,
	);
	assert.deepEqual(signals.map((s) => s.kind), ["turn-hung"]);
	assert.match(signals[0].detail, /阈值 50/); // max(20, 40) + grace 10
	assert.match(signals[0].detail, /超预报沉默/); // 留痕：被预报延后的沉默
	assert.match(signals[0].detail, /40 分钟/);
});

test("预期沉默期③：预报到期 → 立即恢复基线阈值，真沉默照报（留痕「已到期」）", () => {
	// 40min 预报于 60min 前申报 → 已过期；静默 25min 按基线 20 照报
	const signals = evaluateSignals(
		[],
		[snap({ sessionId: "t1", lastEventAt: min(25), expectedSilence: { minutes: 40, declaredAt: min(60) } })],
		TH,
		NOW,
	);
	assert.deepEqual(signals.map((s) => s.kind), ["turn-hung"]);
	assert.match(signals[0].detail, /阈值 20/);
	assert.match(signals[0].detail, /已到期恢复原阈值/);
});

test("预期沉默期：上限戴帽（silenceMaxMin）+ 坏申报回退基线", () => {
	// 申报 10000min 被戴帽 120 → 阈值 max(20,120)+10=130；静默 200min 仍会报
	const hung = resolveTurnHungThreshold(TH, snap({ lastEventAt: min(1), expectedSilence: { minutes: 10000, declaredAt: min(2) } }), NOW);
	assert.equal(hung.thresholdMin, 130);
	const over = evaluateSignals(
		[],
		[snap({ sessionId: "t1", lastEventAt: min(200), expectedSilence: { minutes: 10000, declaredAt: min(201) } })],
		TH,
		NOW,
	);
	assert.deepEqual(over.map((s) => s.kind), ["turn-hung"]);
	// 坏 declaredAt / 非法 minutes → 回退基线
	const bad = resolveTurnHungThreshold(TH, snap({ lastEventAt: min(1), expectedSilence: { minutes: 40, declaredAt: "oops" } }), NOW);
	assert.equal(bad.thresholdMin, 20);
	assert.equal(resolveTurnHungThreshold(TH, snap({ lastEventAt: min(1), expectedSilence: { minutes: 0, declaredAt: min(2) } }), NOW).thresholdMin, 20);
});
