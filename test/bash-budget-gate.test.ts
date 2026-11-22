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
