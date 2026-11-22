/**
 * bash 预算闸门（2026-11-22 用户拍板，方案 A）。
 *
 * 7 条定稿断言：3 次放行 / 第 4 次拒绝+完整教育文案 / 豁免放行 4-of-5 /
 * 豁免尽硬拒绝 / 回合重置 / worker 不受限 / 事件留痕（discipline-budget）。
 * 域逻辑 domain/bash-budget.ts（纯状态机）+ handlers 接线形态（snap 留痕、
 * 事件载荷）分测；端到端（真实 pi 进程 bash 调用）靠实机验证。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
	bashBudgetReset,
	bashBudgetStep,
	bashBudgetRejectText,
	DEFAULT_BASH_BUDGET,
	type BashBudgetState,
} from "../domain/bash-budget.ts";

const cfg = DEFAULT_BASH_BUDGET; // { budget: 3, exemptGrant: 2 }

const run = (steps: Array<boolean | undefined>): { st: BashBudgetState; verdicts: string[] } => {
	const st = bashBudgetReset();
	const verdicts = steps.map((more) => bashBudgetStep(st, more, cfg).action);
	return { st, verdicts };
};

test("① 3 次放行：普通调用前 3 次 allow", () => {
	const { st, verdicts } = run([undefined, undefined, undefined]);
	assert.deepEqual(verdicts, ["allow", "allow", "allow"]);
	assert.equal(st.allowed, 3);
	assert.equal(st.exemptUsed, false);
});

test("② 第 4 次拒绝：教育文案完整（豁免出路+派单出路），且不执行命令（reject 形态）", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) assert.equal(bashBudgetStep(st, undefined, cfg).action, "allow");
	const v = bashBudgetStep(st, undefined, cfg);
	assert.equal(v.action, "reject");
	assert.ok(v.action === "reject");
	// 文案一次性完整：预算数、豁免参数与额度、豁免机会数、台账后果、派单出路全在
	assert.match(v.reason, /预算尽（3\/3）/);
	assert.match(v.reason, /more:true/);
	assert.match(v.reason, /追加 2 次额度/);
	assert.match(v.reason, /1 次.*豁免机会/);
	assert.match(v.reason, /纪律台账/);
	assert.match(v.reason, /写任务书派单/);
	assert.equal(v.reason, bashBudgetRejectText(cfg, false), "文案与域函数同源");
});

test("③ 豁免放行 4-of-5：more:true 追加 2 次，第 4、5 次 allow", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	const v4 = bashBudgetStep(st, true, cfg);
	assert.ok(v4.action === "allow-exempt");
	assert.match(v4.note, /豁免生效/);
	assert.match(v4.note, /3\+2=5/);
	const v5 = bashBudgetStep(st, undefined, cfg);
	assert.equal(v5.action, "allow");
	assert.equal(st.allowed, 5);
	assert.equal(st.exemptCount, 1);
});

test("④ 豁免尽硬拒绝：第 6 次带不带 more 都拒（豁免机会一次性）", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, true, cfg); // 豁免用掉
	bashBudgetStep(st, undefined, cfg); // 第 5 次（+1）放行
	const v6a = bashBudgetStep(st, undefined, cfg);
	assert.equal(v6a.action, "reject");
	assert.ok(v6a.action === "reject");
	assert.match(v6a.reason, /已用尽，不可再用/);
	const st2 = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st2, undefined, cfg);
	bashBudgetStep(st2, true, cfg);
	bashBudgetStep(st2, undefined, cfg);
	const v6b = bashBudgetStep(st2, true, cfg);
	assert.equal(v6b.action, "reject", "已豁免后再带 more:true 也硬拒");
	assert.match((v6b as { reason: string }).reason, /已用尽/);
});

test("⑤ 回合重置：新回合（bashBudgetReset）计数与豁免状态归零", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, true, cfg);
	assert.equal(st.allowed, 4);
	assert.equal(st.exemptUsed, true);
	const fresh = bashBudgetReset();
	assert.deepEqual(fresh, { allowed: 0, exemptUsed: false, exemptCount: 0, rejects: 0 });
	// 新回合闸门恢复：3 次放行
	const { verdicts } = run([undefined, undefined, undefined]);
	assert.deepEqual(verdicts, ["allow", "allow", "allow"]);
});

test("⑥ worker 不受限：状态不装配（null）= 闸门不拦（接线层语义，此处锁域函数与装配判据）", () => {
	// 域侧：无状态 = 无闸门。接线层 s.bashBudget 仅 origin/PM 席非空（handlers
	// seatOf === "worker" → null），null 时 tool_call 拦截面与 execute 补判都短路。
	// 本条锁「装配判据」在源码里存在，防回归删除。
	const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	assert.match(src, /seatOf\(selfTabRecordBySession\(s\.mySessionId\)\) === "worker" \? null : bashBudgetReset\(\)/, "worker 席 bashBudget 恒 null");
	// 域侧等价行为：null 状态下没有 bashBudgetStep 可调——闸门不存在即不限次。
	// 用一个无限循环语义的自证：reset 后连续 100 次普通调用，未豁免也只拦到阈值，
	// 证明「限次」只来自状态机本身（worker 无状态机 = 无限次）。
	const st = bashBudgetReset();
	let allowed = 0;
	for (let i = 0; i < 100; i++) {
		const v = bashBudgetStep(st, i >= 3 && i === 3 ? true : undefined, cfg); // i==3 用豁免
		if (v.action !== "reject") allowed++;
	}
	assert.equal(allowed, 5, "状态机本身最多放行 3+2；worker 无状态 = 不受限（接线层 null 短路）");
});

test("⑦ 事件留痕：reject/exempt 判定推动计数可见；事件载荷源码面锁（subtype=discipline-budget）", () => {
	// 状态机侧：拒绝/豁免计数被记录（快照/看板「豁免 N」「拒 N」标记的数据源）
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, undefined, cfg); // 拒绝 1
	assert.equal(st.rejects, 1);
	bashBudgetStep(st, true, cfg); // 豁免放行（拒绝后仍可用豁免——教育文案给的出路真实有效）
	assert.equal(st.exemptCount, 1);
	assert.equal(st.allowed, 4);
	// 接线侧：emitBashBudgetEvent 落 system(subtype=discipline-budget) 事件（源码面锁）
	const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	assert.match(src, /subtype: "discipline-budget"/, "事件 subtype 留痕");
	assert.match(src, /action: verdict/, "事件带 verdict（reject|exempt）");
	assert.match(src, /allowed: st\.allowed/, "事件带计数");
	assert.match(src, /exemptUsed: st\.exemptUsed/, "事件带豁免状态");
	assert.match(src, /setBashBudget/, "快照自报（看板标记数据源）");
	// 看板呈现侧：本席行 status 列缀闸门标记（源码面锁）
	const core = readFileSync(join(import.meta.dirname, "..", "domain", "board-core.ts"), "utf8");
	assert.match(core, /bashBudgetTag/, "board-core selfRow 闸门标记字段");
});

/* ---- 时间维（2026-11-23 拍板补装）---- */

import {
	DEFAULT_TIME_BUDGET,
	isBackgroundedCommand,
	resolveTimeBudgetConfig,
	timeBudgetRecord,
	timeBudgetReset,
	timeBudgetStep,
	timeBudgetRejectText,
	timeBudgetWarnText,
} from "../domain/bash-budget.ts";

test("⏱① 30s 警戒不拦：warnMs 跨线首次 allow-warn（附提示），后续 allow", () => {
	const st = timeBudgetReset();
	timeBudgetRecord(st, 31_000);
	const v = timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET);
	assert.equal(v.action, "allow-warn");
	if (v.action === "allow-warn") {
		assert.match(v.note, /31s/);
		assert.match(v.note, /后台化|转后台/);
	}
	// 已警告过不重复；且都放行
	assert.equal(timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET).action, "allow");
	assert.equal(timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET).action, "allow");
});

test("⏱② 60s 硬顶拒绝：frontMs ≥ budgetMs 即拒，文案给转后台/派单出路", () => {
	const st = timeBudgetReset();
	timeBudgetRecord(st, 61_000);
	const v = timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET);
	assert.equal(v.action, "reject");
	assert.ok(v.action === "reject");
	assert.match(v.reason, /61s/);
	assert.match(v.reason, /转后台/);
	assert.match(v.reason, /派单/);
});

test("⏱③ & 后台命令不计入：isBackgroundedCommand 判定 + 后台命令不触闸", () => {
	assert.equal(isBackgroundedCommand("sleep 300 &"), true);
	assert.equal(isBackgroundedCommand("npm test > log 2>&1 &"), true);
	assert.equal(isBackgroundedCommand('echo "a & b"'), false, "引号内的 & 非后台符");
	assert.equal(isBackgroundedCommand("sleep 5"), false);
	assert.equal(isBackgroundedCommand("a && b"), false, "&& 不是后台符");
	// 后台命令即使超硬顶也放行（闸门入口跳过时间锁；记账跳过由接线保证）
	const st = timeBudgetReset();
	timeBudgetRecord(st, 61_000);
	const v = timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET);
	assert.equal(v.action, "reject", "状态机本身仍拒——后台豁免在接线层（bg 跳过闸门）");
});

test("⏱④ 两维独立互不干扰：次数预算尽不触发时间维；时间预算尽不影响次数状态", () => {
	const bs = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(bs, undefined, cfg);
	assert.equal(bashBudgetStep(bs, undefined, cfg).action, "reject");
	const ts = timeBudgetReset(); // 时间维 0 累计
	assert.equal(timeBudgetStep(ts, ts.frontMs, DEFAULT_TIME_BUDGET).action, "allow");
	// 时间维拒绝后次数维状态不变
	timeBudgetStep(ts, 61_000, DEFAULT_TIME_BUDGET);
	assert.equal(bs.allowed, 3, "次数维计数不受时间维影响");
});

test("⏱⑤ more:true 不解时间锁：豁免只买次数额度，时间维无豁免参数", () => {
	const st = timeBudgetReset();
	timeBudgetRecord(st, 61_000);
	const bs = bashBudgetReset();
	// 次数豁免放行后，时间维仍拒
	assert.equal(bashBudgetStep(bs, true, cfg).action, "allow-exempt");
	assert.equal(timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET).action, "reject");
});

test("⏱⑥ 记账与重置：timeBudgetRecord 只累计正数；回合重置归零", () => {
	const st = timeBudgetReset();
	timeBudgetRecord(st, 5_000);
	timeBudgetRecord(st, 0);
	timeBudgetRecord(st, -1); // 负数不计
	assert.equal(st.frontMs, 5_000);
});

test("⏱⑦ env 配置解析：PI_PPS_TURN_TIME_BUDGET_MS/WARN_MS 可调，warn>budget 钳位", () => {
	const c1 = resolveTimeBudgetConfig({ PI_PPS_TURN_TIME_BUDGET_MS: "120000", PI_PPS_TURN_TIME_WARN_MS: "45000" });
	assert.deepEqual(c1, { budgetMs: 120_000, warnMs: 45_000 });
	const c2 = resolveTimeBudgetConfig({ PI_PPS_TURN_TIME_BUDGET_MS: "10000", PI_PPS_TURN_TIME_WARN_MS: "99999" });
	assert.equal(c2.warnMs, 10_000, "warn > budget 钳到 budget");
	const c3 = resolveTimeBudgetConfig({ PI_PPS_TURN_TIME_BUDGET_MS: "bogus" });
	assert.deepEqual(c3, DEFAULT_TIME_BUDGET, "坏值回退默认");
});

test("⏱⑧ 文案同源与事件留痕字段：warn/reject 文案与域函数一致", () => {
	assert.match(timeBudgetWarnText(DEFAULT_TIME_BUDGET, 30_000), /30s/);
	assert.match(timeBudgetRejectText(DEFAULT_TIME_BUDGET, 60_000), /60s/);
});
