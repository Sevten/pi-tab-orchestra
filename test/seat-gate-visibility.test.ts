/**
 * ④ seat-gate 连续拒绝可见性单（2026-11-20 拍板）：
 * 阈值解析（env 可配/非法回退/0 关闭）、达阈提示一次、同段不重复、放行复位。
 * 信息层红线：纯计数器不写任何 wd/告警事件（结构上无 emit 依赖即保证）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

process.env.PI_PPS_TEST = "1";
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-seatgate-vis-state-"));

import {
	SeatGateVisibilityCounter,
	resolveSeatGateVisibilityN,
	SEAT_GATE_VISIBILITY_DEFAULT_N,
	SEAT_GATE_VISIBILITY_ENV_VAR,
	SEAT_GATE_VISIBILITY_HINT,
} from "../domain/seat-gate-visibility.ts";

describe("阈值解析", () => {
	test("缺省 = 5", () => {
		assert.equal(resolveSeatGateVisibilityN({}), SEAT_GATE_VISIBILITY_DEFAULT_N);
		assert.equal(SEAT_GATE_VISIBILITY_DEFAULT_N, 5);
	});
	test("env 可配；非法回退默认", () => {
		assert.equal(resolveSeatGateVisibilityN({ [SEAT_GATE_VISIBILITY_ENV_VAR]: "3" }), 3);
		assert.equal(resolveSeatGateVisibilityN({ [SEAT_GATE_VISIBILITY_ENV_VAR]: "abc" }), SEAT_GATE_VISIBILITY_DEFAULT_N);
	});
	test("0/负 = 关闭（计数仍走，但不提示）", () => {
		assert.equal(resolveSeatGateVisibilityN({ [SEAT_GATE_VISIBILITY_ENV_VAR]: "0" }), 0);
		const c = new SeatGateVisibilityCounter(0);
		for (let i = 0; i < 100; i++) assert.equal(c.record().reached, false);
	});
});

describe("连续拒绝计数器", () => {
	test("默认第 5 次拒绝首次达阈提示；同段内不重复；第 6 次起不再提示", () => {
		const c = new SeatGateVisibilityCounter(5);
		assert.equal(c.record().reached, false);
		assert.equal(c.record().reached, false);
		assert.equal(c.record().reached, false);
		const fourth = c.record();
		assert.equal(fourth.reached, false);
		const fifth = c.record();
		assert.equal(fifth.reached, true);
		assert.equal(fifth.streak, 5);
		assert.equal(c.record().reached, false, "同段内不重复提示");
		assert.equal(c.record().reached, false);
		assert.match(SEAT_GATE_VISIBILITY_HINT, /监督面失效/);
		assert.match(SEAT_GATE_VISIBILITY_HINT, new RegExp("/seat"));
	});
	test("自配阈值 N=2", () => {
		const c = new SeatGateVisibilityCounter(2);
		assert.equal(c.record().reached, false);
		assert.equal(c.record().reached, true);
	});
	test("放行 reset：问题消提示随之消失，下一段重新计数", () => {
		const c = new SeatGateVisibilityCounter(2);
		c.record();
		assert.equal(c.record().reached, true);
		c.reset();
		assert.equal(c.count, 0);
		assert.equal(c.record().reached, false, "新段重新计");
		assert.equal(c.record().reached, true);
	});
});
