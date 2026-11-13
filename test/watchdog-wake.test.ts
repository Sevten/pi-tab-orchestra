/**
 * 交付唤起（delivery-wake）退役回归（2026-11-11 拍板：敲门便条被 board
 * 「判变定时注入」取代——新回执落账必然 countsKey 判变，通道 1 全覆盖）：
 * 判新函数/候选扫描/便条文案全部退场，watchdog tick 不再产出 delivery-wake 信号。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

test("delivery-wake 退役：判新/扫描/文案导出全部退场，无残留信号面", async () => {
	const core = await import("../supervision/watchdog-core.ts");
	const wd = await import("../supervision/watchdog.ts");
	assert.equal("evaluateDeliveryWakeSignals" in core, false, "判新函数已删");
	assert.equal("formatWakeLine" in core, false, "便条文案已删");
	assert.equal("scanUnconsumedDeliveries" in wd, false, "候选扫描已删");
	assert.equal("deliveryWakeIdleMin" in (await import("../supervision/watchdog-core.ts")).resolveThresholds({}), false, "阈退场");
	const kindUnion = await import("../supervision/watchdog-core.ts");
	void kindUnion;
});

test("退役不误伤：异常信号面仍在（out-stuck/tool-void-burst/debt-question 判定可调）", async () => {
	const { evaluateOutStuckSignals } = await import("../supervision/watchdog-core.ts");
	const { resolveThresholds } = await import("../supervision/watchdog-core.ts");
	assert.equal(typeof evaluateOutStuckSignals, "function");
	const th = resolveThresholds({});
	assert.equal(th.outStuckMin, 30);
	assert.equal(th.toolVoidBurstMax, 3);
});
