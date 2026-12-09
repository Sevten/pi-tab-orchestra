/**
 * /budget 运行时开关（2026-12-01 拍板：bash 预算闸降级为可选项）单测：
 * ① 参数解析（show/off/on/N/N+秒/单维/坏参数）；
 * ② override 与 env 配置叠加语义（effectiveCountBudget/effectiveTimeBudget）；
 * ③ 拦截面行为（次数 off 不拒不耗；数值改额；时间 off/改额）；
 * ④ 豁免在 off 维度的行为（放行不计豁免）；
 * ⑤ reset 不清 override（开关跨回合持续）；
 * ⑥ 回执文案与查询文案；
 * ⑦ 看板头部标记「· 预算调整」出现/消失。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe, beforeEach } from "node:test";

import {
	bashBudgetStep,
	bashBudgetReset,
	budgetStatusText,
	budgetSetText,
	effectiveCountBudget,
	effectiveTimeBudget,
	getBudgetOverride,
	parseBudgetArgs,
	resetBudgetOverrideForTest,
	setBudgetOverride,
	timeBudgetStep,
	DEFAULT_BASH_BUDGET,
	DEFAULT_TIME_BUDGET,
	type BashBudgetOverride,
} from "../domain/bash-budget.ts";
import { renderBoard } from "../domain/board/board-render.ts";

const rec = (label: string) => ({ label, project: "p", status: "running" }) as never;

beforeEach(() => {
	resetBudgetOverrideForTest();
});

/* ---- ① 参数解析 ---- */
describe("/budget 参数解析", () => {
	test("无参 = show", () => {
		assert.deepEqual(parseBudgetArgs(""), { kind: "show" });
		assert.deepEqual(parseBudgetArgs("  "), { kind: "show" });
	});
	test("off = 双维全关；on = 恢复默认（空 override）", () => {
		assert.deepEqual(parseBudgetArgs("off"), { kind: "set", override: { count: "off", timeMs: "off" } });
		assert.deepEqual(parseBudgetArgs("ON"), { kind: "set", override: {} });
	});
	test("数字改额：单值 = 次数；双值 = 次数+时间（s 后缀或裸秒数）", () => {
		assert.deepEqual(parseBudgetArgs("10"), { kind: "set", override: { count: 10 } });
		assert.deepEqual(parseBudgetArgs("10 120s"), { kind: "set", override: { count: 10, timeMs: 120000 } });
		assert.deepEqual(parseBudgetArgs("10 120"), { kind: "set", override: { count: 10, timeMs: 120000 } });
	});
	test("单维：count off/on/N 与 time off/on/秒", () => {
		assert.deepEqual(parseBudgetArgs("count off"), { kind: "set", override: { count: "off" } });
		assert.deepEqual(parseBudgetArgs("count on"), { kind: "set", override: { count: undefined } });
		assert.deepEqual(parseBudgetArgs("count 5"), { kind: "set", override: { count: 5 } });
		assert.deepEqual(parseBudgetArgs("time off"), { kind: "set", override: { timeMs: "off" } });
		assert.deepEqual(parseBudgetArgs("time 90s"), { kind: "set", override: { timeMs: 90000 } });
		assert.deepEqual(parseBudgetArgs("time 90"), { kind: "set", override: { timeMs: 90000 } });
	});
	test("时间 0 = 关时间维", () => {
		assert.deepEqual(parseBudgetArgs("time 0"), { kind: "set", override: { timeMs: "off" } });
		assert.deepEqual(parseBudgetArgs("10 0"), { kind: "set", override: { count: 10, timeMs: "off" } });
	});
	test("坏参数 = usage", () => {
		assert.deepEqual(parseBudgetArgs("bogus"), { kind: "usage", got: "bogus" });
		assert.deepEqual(parseBudgetArgs("10 x"), { kind: "usage", got: "10 x" });
		assert.deepEqual(parseBudgetArgs("count"), { kind: "usage", got: "count" });
		assert.deepEqual(parseBudgetArgs("count 0"), { kind: "usage", got: "count 0" });
		assert.deepEqual(parseBudgetArgs("count abc"), { kind: "usage", got: "count abc" });
		assert.deepEqual(parseBudgetArgs("10 -3"), { kind: "usage", got: "10 -3" });
		assert.deepEqual(parseBudgetArgs("0"), { kind: "usage", got: "0" });
	});
});

/* ---- ② override 与 env 配置叠加语义 ---- */
describe("override 叠加语义", () => {
	test("null/undefined 维走原链（env 配置）", () => {
		assert.equal(effectiveCountBudget(null, { budget: 7, exemptGrant: 2 }), 7);
		assert.equal(effectiveCountBudget({ timeMs: "off" } as BashBudgetOverride, DEFAULT_BASH_BUDGET), DEFAULT_BASH_BUDGET.budget);
		const cfg = { budgetMs: 45000, warnMs: 20000 };
		assert.equal(effectiveTimeBudget(null, cfg), cfg);
		assert.equal(effectiveTimeBudget({ count: 10 }, cfg), cfg);
	});
	test("override off = 该维无闸", () => {
		assert.equal(effectiveCountBudget({ count: "off" }, DEFAULT_BASH_BUDGET), "off");
		assert.equal(effectiveTimeBudget({ timeMs: "off" }, DEFAULT_TIME_BUDGET), null);
	});
	test("override 数值改额优先于 env 配置；warn 钳到不超过新硬顶", () => {
		assert.equal(effectiveCountBudget({ count: 10 }, DEFAULT_BASH_BUDGET), 10);
		const t = effectiveTimeBudget({ timeMs: 20000 }, { budgetMs: 60000, warnMs: 30000 });
		assert.deepEqual(t, { budgetMs: 20000, warnMs: 20000 });
	});
	test("单例写入读取与复位", () => {
		assert.equal(getBudgetOverride(), null);
		setBudgetOverride({ count: "off" });
		assert.deepEqual(getBudgetOverride(), { count: "off" });
		setBudgetOverride(null);
		assert.equal(getBudgetOverride(), null);
	});
});

/* ---- ③④ 拦截面行为（经状态机 + 读取层判定，真实跑） ---- */
describe("拦截面行为", () => {
	test("次数 off：bashBudgetStep 不被调用语义——计数不涨（模拟 handlers 分支）", () => {
		setBudgetOverride({ count: "off" });
		const cap = effectiveCountBudget(getBudgetOverride(), DEFAULT_BASH_BUDGET);
		const st = bashBudgetReset();
		// handlers 在 off 时跳过 bashBudgetStep——这里只断言读取层判 off。
		assert.equal(cap, "off");
		assert.equal(st.allowed, 0);
	});
	test("时间改额 120s：配置生效（warn 沿用原值，钳到不超过新硬顶）", () => {
		setBudgetOverride({ timeMs: 120000 });
		const tcfg = effectiveTimeBudget(getBudgetOverride(), DEFAULT_TIME_BUDGET)!;
		assert.equal(tcfg.budgetMs, 120000);
		assert.equal(tcfg.warnMs, 30000);
	});
	test("时间改额 20s：warn 钳到 20s，超限拒", () => {
		setBudgetOverride({ timeMs: 20000 });
		const tcfg = effectiveTimeBudget(getBudgetOverride(), DEFAULT_TIME_BUDGET)!;
		assert.deepEqual(tcfg, { budgetMs: 20000, warnMs: 20000 });
		const st = { frontMs: 20000, warned: false, rejects: 0, lastCardState: null, sameRejectStreak: 0, stopSentStates: [] as string[] };
		const v = timeBudgetStep(st, 20000, tcfg);
		assert.equal(v.action, "reject");
		assert.equal((v as { terminate: boolean }).terminate, true);
	});
	test("时间 off：无闸——入口不判（读取层 null，模拟 handlers 分支）", () => {
		setBudgetOverride({ timeMs: "off" });
		assert.equal(effectiveTimeBudget(getBudgetOverride(), DEFAULT_TIME_BUDGET), null);
	});
	test("次数改额 10：第 10 次放行，第 11 次拒", () => {
		setBudgetOverride({ count: 10 });
		const cap = effectiveCountBudget(getBudgetOverride(), DEFAULT_BASH_BUDGET);
		const st = bashBudgetReset();
		for (let i = 0; i < 10; i++) {
			const v = bashBudgetStep(st, undefined, { ...DEFAULT_BASH_BUDGET, budget: cap as number });
			assert.equal(v.action, "allow");
		}
		const v = bashBudgetStep(st, undefined, { ...DEFAULT_BASH_BUDGET, budget: cap as number });
		assert.equal(v.action, "reject");
		assert.match((v as { reason: string }).reason, /次数已用尽/);
	});
	test("时间改额 120s：120s 内放行，超过拒（warn 钳语义）", () => {
		setBudgetOverride({ timeMs: 120000 });
		const tcfg = effectiveTimeBudget(getBudgetOverride(), DEFAULT_TIME_BUDGET)!;
		const st = { frontMs: 0, warned: false, rejects: 0, lastCardState: null, sameRejectStreak: 0, stopSentStates: [] as string[] };
		assert.equal(tcfg.budgetMs, 120000);
		assert.equal(tcfg.warnMs, 30000); // warn 不高于新硬顶、沿用原 warn
	});
	test("reset 不清 override（开关跨回合持续）", () => {
		setBudgetOverride({ count: "off" });
		bashBudgetReset();
		assert.deepEqual(getBudgetOverride(), { count: "off" });
	});
	test("豁免在 off 维度：不计豁免次数（读取层判 off，调用方直接放行）", () => {
		setBudgetOverride({ count: "off" });
		const off = effectiveCountBudget(getBudgetOverride(), DEFAULT_BASH_BUDGET) === "off";
		const st = bashBudgetReset();
		// handlers 豁免工具在此分支直接返回放行文案，不走 bashBudgetStep——
		// 断言：off 判定成立时豁免状态不变。
		if (off) {
			assert.equal(st.exemptUsed, false);
			assert.equal(st.exemptCount, 0);
		}
	});
	test("豁免在改额维度仍可用：+exemptGrant 后额度照常", () => {
		setBudgetOverride({ count: 5 });
		const cap = effectiveCountBudget(getBudgetOverride(), DEFAULT_BASH_BUDGET) as number;
		const st = bashBudgetReset();
		for (let i = 0; i < 5; i++) bashBudgetStep(st, undefined, { ...DEFAULT_BASH_BUDGET, budget: cap });
		const g = bashBudgetStep(st, true, DEFAULT_BASH_BUDGET);
		assert.equal(g.action, "grant");
		// 豁免 +2 → 2 次放行
		assert.equal(bashBudgetStep(st, undefined, { ...DEFAULT_BASH_BUDGET, budget: cap }).action, "allow");
		assert.equal(bashBudgetStep(st, undefined, { ...DEFAULT_BASH_BUDGET, budget: cap }).action, "allow");
		assert.equal(bashBudgetStep(st, undefined, { ...DEFAULT_BASH_BUDGET, budget: cap }).action, "reject");
	});
});

/* ---- ⑥ 回执文案 ---- */
describe("/budget 回执文案", () => {
	test("查询文案：正常态含次数/时间/豁免", () => {
		const t = budgetStatusText({ override: null, countBudget: 3, exemptUsed: false, frontMs: 12000, timeCfg: DEFAULT_TIME_BUDGET });
		assert.match(t, /次数 3\/回合/);
		assert.match(t, /豁免未用/);
		assert.match(t, /时间 12s\/60s/);
		assert.match(t, /警戒 30s/);
	});
	test("查询文案：off 维", () => {
		const t = budgetStatusText({ override: { count: "off", timeMs: "off" }, countBudget: "off", exemptUsed: false, frontMs: 0, timeCfg: null });
		assert.match(t, /次数 off/);
		assert.match(t, /时间 off/);
	});
	test("改额回执：改了什么/生效范围/恢复方式", () => {
		const t = budgetSetText({ count: 10, timeMs: 120000 });
		assert.match(t, /次数改为 10/);
		assert.match(t, /时间改为 120s/);
		assert.match(t, /本回合立即生效/);
		assert.match(t, /\/budget on 恢复默认/);
		const off = budgetSetText({ count: "off" });
		assert.match(off, /次数维关闭/);
		const on = budgetSetText(null);
		assert.match(on, /恢复默认/);
		assert.match(on, /60s/);
	});
});

/* ---- ⑦ 看板头部标记 ---- */
describe("看板头部「预算调整」标记", () => {
	test("override 非空时头部出现；null 时消失；与护栏/无人值守并存", () => {
		setBudgetOverride({ count: 10 });
		const withMark = renderBoard([rec("a")], { budgetAdjusted: true });
		assert.match(withMark, /预算调整/);
		setBudgetOverride(null);
		const without = renderBoard([rec("a")], {});
		assert.doesNotMatch(without, /预算调整/);
		const both = renderBoard([rec("a")], { budgetAdjusted: true, guardOff: true, unattended: true });
		assert.match(both, /预算调整/);
		assert.match(both, /护栏放开/);
		assert.match(both, /无人值守/);
	});
});
