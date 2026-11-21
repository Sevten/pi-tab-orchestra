/**
 * 补录五十二：PM 违规治理双层约束（2026-11-18 用户拍板「派」，PM 提案 3+5 组合）。
 *
 * 病灶（2026-11-18 09:19–09:24 实证）：PM 席连续 16 次长动作硬扛只读查证，吃满软提醒
 * 仍不收敛。PM 自省第一层根因 = **回合间失忆**：软提醒是回合内信号，`OriginBudget.onInput()`
 * 一清零，下回合开工对模型就不可见 ——「每次都像第一次被提醒」。
 *
 * 层 A（violation-state，治失忆）：回合收尾落盘最终违规计数 → session_start 按阈值注入
 *   纪律回顾（triggerTurn:false）；计数随新回合落盘而重置（注入的是「上回合的记录」）。
 * 层 B（violationGate，治「知道但不动」）：上一回合已过升级档 → idle 唤醒尾巴改写为
 *   「限派单/只读」并留痕 `violation-gate:N`；用户真实输入起回合永不拦；用户输入 + 零违规
 *   → 计数清零、门自动抬起。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { violationGate } from "../domain/board-core.ts";
import {
	VIOLATION_STATE_FILE,
	effectiveViolationState,
	endTurnViolationState,
	emptyViolationState,
	parseViolationState,
	readViolationState,
	violationEscalated,
	violationRecallText,
	violationStatePath,
	violationWakeHint,
	writeViolationState,
} from "../domain/violation-state.ts";
import { OriginBudget, DEFAULT_ORIGIN_BUDGET } from "../domain/origin-budget.ts";

const T = 3; // 默认软阈值

/* ================================================================== */
/* 层 B：violationGate 纯函数（阈值边界）                               */
/* ================================================================== */

describe("层 B violationGate：阈值边界（升级档 = threshold+2）", () => {
	test("① 低于升级档放行：0 / threshold / threshold+1 全部 allow", () => {
		for (const n of [0, 1, T, T + 1]) {
			assert.deepEqual(violationGate({ priorViolations: n, threshold: T }), { allow: true, reason: "below-escalation" }, `n=${n} 应放行`);
		}
	});
	test("① 达到升级档门落：= threshold+2 及更高 → allow:false", () => {
		for (const n of [T + 2, T + 3, 16]) {
			assert.deepEqual(violationGate({ priorViolations: n, threshold: T }), { allow: false, reason: "violation-escalation" }, `n=${n} 应门落`);
		}
	});
	test("阈值未配置（<=0）/ 坏数据 → 放行（治理面不得因坏配置锁死唤醒）", () => {
		assert.equal(violationGate({ priorViolations: 99, threshold: 0 }).allow, true);
		assert.equal(violationGate({ priorViolations: NaN, threshold: T }).allow, true);
		assert.equal(violationGate({ priorViolations: -5, threshold: T }).allow, true);
	});
	test("与 errorPauseGate 语义互不吞：两道门各自独立判定（并存不互相放行/否决）", async () => {
		const { errorPauseGate } = await import("../domain/board-core.ts");
		// 有 LLM 错误但零违规：error 门暂停、violation 门放行 → 各判各的
		const errOn = errorPauseGate({ apiFailStreak: 3, lastErrorAt: "2026-11-18T01:00:00Z" });
		assert.equal(errOn.paused, true);
		assert.equal(violationGate({ priorViolations: 0, threshold: T }).allow, true);
		// 零错误但违规升级：error 门放行、violation 门落 → 各判各的
		const errOff = errorPauseGate({ apiFailStreak: 0 });
		assert.equal(errOff.paused, false);
		assert.equal(violationGate({ priorViolations: T + 2, threshold: T }).allow, false);
	});
	test("门落文案：限派单/只读 + 指向后台/派单（不含「请处置或继续」）", () => {
		const hint = violationWakeHint(5);
		assert.match(hint, /违规 5 次/);
		assert.match(hint, /限派单\/只读/);
		assert.match(hint, /后台跑或派 tab/);
		assert.doesNotMatch(hint, /请处置或继续/);
	});
});

/* ================================================================== */
/* 层 A：启动注入文案与条件                                             */
/* ================================================================== */

describe("层 A violationRecallText：注入条件与文案", () => {
	test("② 已过升级档才注入：文案含次数、阈值、三要素（角色错位+数字+动作）与决策前置", () => {
		const text = violationRecallText({ lastTurnViolations: T + 2, lastTurnSoftThreshold: T, streak: 1 });
		assert.ok(text, "过升级档应注入");
		assert.match(text!, /【纪律回顾】/);
		assert.match(text!, new RegExp(`连跑 ${T + 2} 条命令`));
		assert.match(text!, new RegExp(`软阈值 ${T}`));
		assert.match(text!, /替工人干活/);
		assert.match(text!, /改后台/);
		assert.match(text!, /tab_spawn/);
		assert.match(text!, /哪些活该后台、哪些该派单/);
		assert.ok(!text!.includes("CHARTER-PM"), "去黑话（改写单 2026-11-22）");
		// 诚实边界：只说上回合，并给出出路（不是永久的污点）
		assert.match(text!, /只记上一回合/);
	});
	test("② 未过升级档不注入：0 次 / 只吃第 1 次软提醒（=threshold）/ threshold+1", () => {
		for (const n of [0, T, T + 1]) {
			assert.equal(violationRecallText({ lastTurnViolations: n, lastTurnSoftThreshold: T, streak: 0 }), null, `n=${n} 不应注入`);
		}
	});
	test("② 阈值缺失/坏数据 → 不注入（无法判升级档就不敲打）", () => {
		assert.equal(violationRecallText(emptyViolationState()), null);
		assert.equal(violationRecallText({ lastTurnViolations: 99, lastTurnSoftThreshold: 0, streak: 1 }), null);
	});
	test("violationEscalated 与 violationGate 同口径（注入说违规 ⇔ 门落）", () => {
		for (const n of [0, T, T + 1, T + 2, T + 5]) {
			const st = { lastTurnViolations: n, lastTurnSoftThreshold: T, streak: 0 };
			assert.equal(violationEscalated(st), !violationGate({ priorViolations: n, threshold: T }).allow, `n=${n} 两线口径应一致`);
		}
	});
	test("③ 清零点：用户真实输入迟到 → 上回合记录作废（注入的是上回合，不是永久污点）", () => {
		const st = { lastTurnViolations: T + 3, lastTurnSoftThreshold: T, lastTurnAt: "2026-11-18T01:00:00.000Z", streak: 2 };
		// 验收后用户发话、新回合还没落盘（lastTurnAt 仍是旧回合）：按零违规
		const folded = effectiveViolationState(st, "2026-11-18T02:00:00.000Z");
		assert.equal(folded.lastTurnViolations, 0);
		assert.equal(violationRecallText(folded), null);
		// 没有新用户输入 → 原样注入
		assert.equal(effectiveViolationState(st, undefined).lastTurnViolations, T + 3);
		assert.equal(effectiveViolationState(st, "2026-11-18T00:30:00.000Z").lastTurnViolations, T + 3);
	});
});

/* ================================================================== */
/* 层 B 回春 + OriginBudget.endTurn                                     */
/* ================================================================== */

describe("层 B 回春：用户输入起回合零违规 → 清零、门抬起", () => {
	test("④ 用户真实输入 + 本回合零违规 → 清零，门从落→抬", () => {
		const prior = { lastTurnViolations: T + 4, lastTurnSoftThreshold: T, lastTurnAt: "2026-11-18T01:00:00.000Z", streak: 3 };
		assert.equal(violationGate({ priorViolations: prior.lastTurnViolations, threshold: T }).allow, false);
		const next = endTurnViolationState(prior, { violations: 0, threshold: T, userInput: true }, "2026-11-18T03:00:00.000Z");
		assert.deepEqual(next, { lastTurnViolations: 0, lastTurnSoftThreshold: T, lastTurnAt: "2026-11-18T03:00:00.000Z", streak: 0 });
		assert.equal(violationGate({ priorViolations: next.lastTurnViolations, threshold: T }).allow, true, "门应自动抬起");
	});
	test("④ 干净回合（非用户输入）同样清零——违规是「本回合的事」，不继承污点", () => {
		const prior = { lastTurnViolations: T + 4, lastTurnSoftThreshold: T, streak: 3 };
		const next = endTurnViolationState(prior, { violations: 0, threshold: T, userInput: false });
		assert.equal(next.lastTurnViolations, 0);
		assert.equal(next.streak, 0);
	});
	test("违规回合写回本回合次数并累计 streak（连续违规可读）", () => {
		const a = endTurnViolationState(emptyViolationState(), { violations: T + 2, threshold: T, userInput: false });
		assert.equal(a.lastTurnViolations, T + 2);
		assert.equal(a.streak, 1);
		const b = endTurnViolationState(a, { violations: T + 5, threshold: T, userInput: false });
		assert.equal(b.streak, 2);
		// 未达软阈的零星长动作不清零计数本身（下回合仍可见），但不计连续
		const c = endTurnViolationState(b, { violations: 1, threshold: T, userInput: false });
		assert.equal(c.lastTurnViolations, 1);
		assert.equal(c.streak, 0);
	});
});

/* ================================================================== */
/* OriginBudget.endTurn：回合收尾快照带 userInput 归因                  */
/* ================================================================== */

describe("OriginBudget.endTurn：回合结算快照（层 A 落盘源 + 层 B 归因）", () => {
	test("interactive 输入起回合 → userInput=true；扩展注入 → false", () => {
		const b = new OriginBudget({ ...DEFAULT_ORIGIN_BUDGET });
		b.onInput("interactive");
		b.onToolCall("bash");
		const t1 = b.endTurn();
		assert.deepEqual({ violations: t1.violations, threshold: t1.threshold, userInput: t1.userInput }, { violations: 1, threshold: T, userInput: true });
		b.onInput("extension");
		const t2 = b.endTurn();
		assert.equal(t2.userInput, false, "扩展注入不算用户真实输入");
		assert.equal(t2.violations, 0);
	});
	test("onInput 仍清零回合内计数（回合边界语义不变）", () => {
		const b = new OriginBudget({ ...DEFAULT_ORIGIN_BUDGET });
		b.onToolCall("bash");
		b.onToolCall("bash");
		assert.equal(b.count, 2);
		b.onInput();
		assert.equal(b.count, 0);
	});
});

/* ================================================================== */
/* 持久化：读写回归 + 向后兼容                                          */
/* ================================================================== */

describe("violation-state 持久化（STATE_ROOT 下 json；老文件无字段=零违规）", () => {
	test("写读往返；文件落在 STATE_ROOT 下", () => {
		const dir = mkdtempSync(join(tmpdir(), "violation-state-"));
		const KEY = "PI_PROJECT_SWITCHER_STATE_ROOT";
		const prev = process.env[KEY];
		process.env[KEY] = dir;
		try {
			assert.equal(violationStatePath(dir), join(dir, VIOLATION_STATE_FILE));
			const st = { lastTurnViolations: 5, lastTurnSoftThreshold: 3, lastTurnAt: "2026-11-18T03:00:00.000Z", streak: 2 };
			assert.equal(writeViolationState(dir, st), true);
			assert.ok(existsSync(join(dir, VIOLATION_STATE_FILE)));
			assert.deepEqual(readViolationState(dir), st);
			// 覆盖写（回合边界：新回合记录顶掉旧回合）
			writeViolationState(dir, { lastTurnViolations: 0, lastTurnSoftThreshold: 3, streak: 0 });
			assert.equal(readViolationState(dir).lastTurnViolations, 0);
		} finally {
			if (prev === undefined) delete process.env[KEY];
			else process.env[KEY] = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("向后兼容：文件缺失 / 空文件 / 坏 JSON / 老格式无字段 → 零违规（绝不抛）", () => {
		const dir = mkdtempSync(join(tmpdir(), "violation-state-compat-"));
		try {
			assert.deepEqual(readViolationState(dir), emptyViolationState(), "文件缺失");
			const p = violationStatePath(dir);
			writeFileSync(p, "", "utf8");
			assert.deepEqual(readViolationState(dir), emptyViolationState(), "空文件");
			writeFileSync(p, "{not json", "utf8");
			assert.deepEqual(readViolationState(dir), emptyViolationState(), "坏 JSON");
			writeFileSync(p, JSON.stringify({ softThreshold: 3, hardThreshold: 999 }), "utf8");
			assert.deepEqual(readViolationState(dir), emptyViolationState(), "老格式无本单字段");
			// 字段类型不对 → 同样零违规
			assert.deepEqual(parseViolationState({ lastTurnViolations: "9" }), emptyViolationState());
			assert.deepEqual(parseViolationState({ lastTurnViolations: -1 }), emptyViolationState());
			assert.deepEqual(parseViolationState(null), emptyViolationState());
			// 合法但残缺：阈值缺失 → 0（= 不判升级档，不注入不门落）
			assert.deepEqual(parseViolationState({ lastTurnViolations: 7 }), { lastTurnViolations: 7, lastTurnSoftThreshold: 0, streak: 0 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("写路径过测试护栏：测试环境拒写生产 STATE_ROOT（返回 false，不抛给调用方）", () => {
		const prevHome = process.env["HOME"];
		const prevEnv = process.env["NODE_ENV"];
		process.env["HOME"] = "/home/tester";
		process.env["NODE_ENV"] = "test";
		try {
			assert.equal(writeViolationState("/home/tester/.pi/agent/pi-project-switcher", emptyViolationState()), false);
		} finally {
			if (prevHome === undefined) delete process.env["HOME"];
			else process.env["HOME"] = prevHome;
			if (prevEnv === undefined) delete process.env["NODE_ENV"];
			else process.env["NODE_ENV"] = prevEnv;
		}
	});
	test("真实会话形态回归：16 连违规落盘 → 注入 + 门落；用户发话后清零", () => {
		const dir = mkdtempSync(join(tmpdir(), "violation-state-real-"));
		try {
			writeViolationState(dir, { lastTurnViolations: 16, lastTurnSoftThreshold: 3, lastTurnAt: "2026-11-18T01:24:00.000Z", streak: 6 });
			const st = readViolationState(dir);
			assert.ok(violationRecallText(st)?.includes("连跑 16 条命令"));
			assert.equal(violationGate({ priorViolations: st.lastTurnViolations, threshold: st.lastTurnSoftThreshold }).allow, false);
			// 用户发话（新回合未落盘）→ 启动注入不再抱怨
			assert.equal(violationRecallText(effectiveViolationState(st, "2026-11-18T01:30:00.000Z")), null);
			// 干净回合落盘 → 门抬起
			writeViolationState(dir, endTurnViolationState(st, { violations: 0, threshold: 3, userInput: true }, "2026-11-18T01:31:00.000Z"));
			const after = readViolationState(dir);
			assert.equal(violationGate({ priorViolations: after.lastTurnViolations, threshold: after.lastTurnSoftThreshold }).allow, true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
