/**
 * ⑨ 交付唤起（拉模式短延迟，2026-11-10 拍板）：
 * - origin 空闲 > N 且有未消费投递 → 一行唤起（断言无正文）；
 * - origin 活跃 → 不唤；消费（ack/consume/void）→ 永久退出候选；
 * - 同一投递同一沉默周期只唤一次，沉默周期重新计时后才可再唤；
 * - env PI_PPS_DELIVERY_WAKE_IDLE_MIN 覆盖 N。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { appendEvent } from "../events.ts";
import {
	evaluateDeliveryWakeSignals,
	formatWakeLine,
	resolveThresholds,
	type WakeDeliveryView,
} from "../watchdog-core.ts";
import { resolveWatchdogConfig, scanUnconsumedDeliveries } from "../watchdog.ts";

const MIN = 60000;
const th = { ...resolveThresholds({}), deliveryWakeIdleMin: 10 };
const d = (over: Partial<WakeDeliveryView> = {}): WakeDeliveryView => ({
	id: "dl-1",
	tab: "api-abc",
	kind: "结论",
	settledAt: new Date(15 * MIN).toISOString(),
	originSessionId: "origin-1",
	...over,
});

test("① origin 空闲>N 且未消费 → 一行唤起，断言无正文", () => {
	const now = 30 * MIN; // 投递后 30 分钟
	const lastActive = new Date(30 * MIN - 20 * MIN).toISOString(); // 空闲 20 分钟
	const { signals, wakeState } = evaluateDeliveryWakeSignals(
		[d({ settledAt: new Date(15 * MIN).toISOString() })],
		new Map([["origin-1", lastActive]]),
		th,
		now,
	);
	assert.equal(signals.length, 1);
	assert.equal(signals[0].kind, "delivery-wake");
	assert.equal(signals[0].originSessionId, "origin-1");
	const line = signals[0].detail;
	assert.ok(!line.includes("\n"), "唤起必须只有一行");
	assert.equal(line, "[watchdog·交付唤起] api-abc 投递未处置 · kind:结论 · 已等 15 分钟");
	assert.ok(!line.includes("正文"), "不带投递正文");
	assert.equal(wakeState["dl-1"], signals[0].at);
});

test("② origin 活跃（最近活动在 N 分钟内）→ 不唤", () => {
	const now = 30 * MIN;
	const { signals } = evaluateDeliveryWakeSignals(
		[d()],
		new Map([["origin-1", new Date(now - 3 * MIN).toISOString()]]),
		th,
		now,
	);
	assert.equal(signals.length, 0);
});

test("②b origin 活动信号不可得 → 保守不唤", () => {
	const { signals } = evaluateDeliveryWakeSignals([d()], new Map(), th, 30 * MIN);
	assert.equal(signals.length, 0);
});

test("③④ 新账敲一次：唤起后旧账永不重敲（沉默周期重发已废）", () => {
	const idleAt = new Date(0).toISOString(); // origin 一直空闲
	const { signals, wakeState } = evaluateDeliveryWakeSignals([d()], new Map([["origin-1", idleAt]]), th, 20 * MIN);
	assert.equal(signals.length, 1);
	// 1 分钟后：不重敲
	const again1 = evaluateDeliveryWakeSignals([d()], new Map([["origin-1", idleAt]]), th, 21 * MIN, wakeState);
	assert.equal(again1.signals.length, 0);
	// 远超任何沉默周期（10 分钟）后：仍不重敲——旧债不重敲，敲门只一次
	const again2 = evaluateDeliveryWakeSignals([d()], new Map([["origin-1", idleAt]]), th, 20 * MIN + 24 * 60 * MIN, wakeState);
	assert.equal(again2.signals.length, 0, "旧债未消费不重敲");
	// 新账（另一封从未敲过的投递）照样敲，且只敲它一个
	const { signals: newSig } = evaluateDeliveryWakeSignals(
		[d(), d({ id: "dl-2", settledAt: new Date(15 * MIN).toISOString() })],
		new Map([["origin-1", idleAt]]), th, 20 * MIN + 24 * 60 * MIN, again2.wakeState);
	assert.equal(newSig.length, 1, "新账敲一次");
	assert.ok(newSig[0].detail.includes("已等"), "只敲新账 dl-2");
});

test("⑦ 接收方已终态的投递不参与敲门", () => {
	const idleAt = new Date(0).toISOString();
	const { signals, wakeState } = evaluateDeliveryWakeSignals(
		[d({ receiverTerminal: true })],
		new Map([["origin-1", idleAt]]), th, 30 * MIN);
	assert.equal(signals.length, 0, "终态接收方不敲");
	assert.equal(wakeState["dl-1"], undefined, "终态不占去重名额");
	// 投影相位修正为非终态后按新账判定
	const later = evaluateDeliveryWakeSignals([d()], new Map([["origin-1", idleAt]]), th, 30 * MIN, wakeState);
	assert.equal(later.signals.length, 1);
});

test("⑤ consume/ack 后不再进候选（scanUnconsumedDeliveries 权威态判定）", () => {
	const root = join(tmpdir(), `pps-wake-test-${process.pid}-${Date.now()}`);
	mkdirSync(root, { recursive: true });
	const eventsDir = join(root, "events", "wake-slug");
	// registry：tab sessionId → origin 地址
	writeFileSync(
		join(root, "tabs.json"),
		JSON.stringify({
			tabs: [
				{
					windowId: "@1",
					label: "api-abc",
					originSessionId: "origin-9",
					sessionFile: "/tmp/sessions/2026-11-10T00-00-00Z_tab-s1.jsonl",
				},
			],
		}),
	);
	appendEvent(eventsDir, { type: "deliver", tab: "api-abc", sessionId: "tab-s1", deliveryId: "dl-a", kind: "结论", settledAt: "2026-11-10T10:00:00Z", by: "tab" });
	const before = scanUnconsumedDeliveries(root);
	assert.deepEqual(
		before.filter((x) => x.id === "dl-a").map((x) => ({ id: x.id, origin: x.originSessionId })),
		[{ id: "dl-a", origin: "origin-9" }],
	);
	// ack 蕴含 consume：终态落定 → 永久退出候选
	appendEvent(eventsDir, { type: "ack", tab: "api-abc", sessionId: "tab-s1", deliveryId: "dl-a", disposition: "已交付", by: "origin" });
	const after = scanUnconsumedDeliveries(root);
	assert.equal(after.filter((x) => x.id === "dl-a").length, 0, "已消费投递必须退出唤起候选");
});

test("⑥ env PI_PPS_DELIVERY_WAKE_IDLE_MIN 覆盖 N（阈值与配置两处同源）", () => {
	assert.equal(resolveThresholds({ PI_PPS_DELIVERY_WAKE_IDLE_MIN: "3" }).deliveryWakeIdleMin, 3);
	assert.equal(resolveThresholds({ PI_PPS_DELIVERY_WAKE_IDLE_MIN: "bad" }).deliveryWakeIdleMin, 10);
	const cfg = resolveWatchdogConfig({ PI_PPS_DELIVERY_WAKE_IDLE_MIN: "7" });
	assert.equal(cfg.thresholds.deliveryWakeIdleMin, 7);
	const idleAt = new Date(0).toISOString();
	const th7 = { ...resolveThresholds({}), deliveryWakeIdleMin: 7 };
	const first = evaluateDeliveryWakeSignals([d()], new Map([["origin-1", idleAt]]), th7, 8 * MIN);
	assert.equal(first.signals.length, 1);
	const suppressed = evaluateDeliveryWakeSignals([d()], new Map([["origin-1", idleAt]]), th7, 10 * MIN, first.wakeState);
	assert.equal(suppressed.signals.length, 0, "敲过的旧账不再敲");
});

test("formatWakeLine：时长人读格式（分钟/小时）", () => {
	assert.equal(formatWakeLine("t", "提问", 5 * MIN), "[watchdog·交付唤起] t 投递未处置 · kind:提问 · 已等 5 分钟");
	assert.equal(formatWakeLine("t", "结论", 90 * MIN), "[watchdog·交付唤起] t 投递未处置 · kind:结论 · 已等 1 小时 30 分");
	assert.equal(formatWakeLine("t", "结论", 120 * MIN), "[watchdog·交付唤起] t 投递未处置 · kind:结论 · 已等 2 小时");
});

/* 2026-11-11 误报/漏报专项（watchdog 判新 id 集核实 + 冷启动豁免落地） */

test("误报路径：冷启动陈账静默登记不敲（04:11Z 僵尸旧账全量敲门回归）", () => {
	const idleAt = new Date(0).toISOString();
	// 僵尸旧账：已等 19 小时（delivery-ledger P1 前历史回放形态）
	const zombie = d({ id: "dl-zombie", settledAt: new Date(20 * MIN - 19 * 60 * MIN).toISOString() });
	const cold = evaluateDeliveryWakeSignals([zombie], new Map([["origin-1", idleAt]]), th, 20 * MIN);
	assert.equal(cold.signals.length, 0, "冷启动陈账（>60min）不敲——历史积压不是新账");
	assert.ok(cold.wakeState["dl-zombie"], "陈账静默登记入去重集");
	// 二次 tick（状态已在）：仍不敲
	const again = evaluateDeliveryWakeSignals([zombie], new Map([["origin-1", idleAt]]), th, 25 * MIN, cold.wakeState);
	assert.equal(again.signals.length, 0);
	// 冷启动新账（≤60min）照敲：首封正常投递不牺牲豁免误伤
	const fresh = evaluateDeliveryWakeSignals(
		[zombie, d({ id: "dl-fresh", settledAt: new Date(5 * MIN).toISOString() })],
		new Map([["origin-1", idleAt]]), th, 20 * MIN, cold.wakeState,
	);
	assert.equal(fresh.signals.length, 1, "冷启动后新账照敲");
	assert.equal(fresh.signals[0].tabLabel, "api-abc");
});

test("ack 后新投递漏报路径：ack 清账后新 id 必敲（数值型判新 1→(ack)→0→1 会漏，id 集不漏）", () => {
	const idleAt = new Date(0).toISOString();
	// 第一封敲过并落 state
	const first = evaluateDeliveryWakeSignals([d({ id: "dl-1" })], new Map([["origin-1", idleAt]]), th, 20 * MIN);
	assert.equal(first.signals.length, 1);
	// dl-1 被 ack（投影剔除候选），同刻新投递 dl-2 到达：候选集仍是 1 封但 id 已换
	const second = evaluateDeliveryWakeSignals(
		[d({ id: "dl-2", settledAt: new Date(18 * MIN).toISOString() })],
		new Map([["origin-1", idleAt]]), th, 30 * MIN, first.wakeState,
	);
	assert.equal(second.signals.length, 1, "数值型判新此处 1→1 漏敲；id 集判新必敲");
	assert.notEqual(second.wakeState["dl-2"], undefined);
});

test("同投递二次到达不重敲：id 已在去重集，重复出现零信号", () => {
	const idleAt = new Date(0).toISOString();
	const first = evaluateDeliveryWakeSignals([d({ id: "dl-1" })], new Map([["origin-1", idleAt]]), th, 20 * MIN);
	assert.equal(first.signals.length, 1);
	// 同一投递仍未处置、再次出现在候选集（重复扫描/回放双路径同现）
	const replay = evaluateDeliveryWakeSignals(
		[d({ id: "dl-1" }), d({ id: "dl-1" })],
		new Map([["origin-1", idleAt]]), th, 90 * MIN, first.wakeState,
	);
	assert.equal(replay.signals.length, 0, "同投递终身一次");
});
