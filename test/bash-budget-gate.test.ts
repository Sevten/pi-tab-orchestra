/**
 * bash 预算闸门（2026-11-22 方案 A；2026-11-25 装配假设失效单·方案 1 重构；
 * 2026-11-26 文案终稿单·职责分离重构）。
 *
 * 职责分离终态（用户拍板）：工具结果（红，每次必现）= 纯失败事实一句（三短句
 * 逐字，零出路零教育零工具名）；discipline-notice 卡（状态变化才发）= 出路与
 * 教育全部（卡①次数首拒/卡②豁免用尽/卡③时间维首拒/卡④催停卡 3/6/9 节奏首发+重发；
 * 卡⑤豁免重复申请取消）。豁免授予走 execute 正常返回（isError:false
 * 绿色；重复申请 isError:true 红色，budget-tag-retire 追加单）。同状态连续拒第 6 次
 * terminate 硬终止 + 收尾指令排队不静默（追加单）。断言：三短句逐字 / 卡①-④状态机
 * （首现发卡/同状态不重发/催停节奏/terminate）/ 豁免通道 / 时间维 / 回合重置 /
 * worker 不受限 / 事件留痕 / 接线形态
 * （handlers 源码面锁）/ 旧机制零残留。
 * 域逻辑 domain/bash-budget.ts（纯状态机）+ handlers 接线形态分测；
 * 端到端（真实 pi 进程 bash 调用）靠实机验证。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
	BASH_BUDGET_EXEMPT_TOOL,
	bashBudgetExemptGrantedText,
	bashBudgetExemptRepeatText,
	bashBudgetReset,
	bashBudgetShortRejectText,
	bashBudgetStep,
	cardGateStep,
	DEFAULT_BASH_BUDGET,
	timeBudgetShortRejectText,
	type BashBudgetState,
	type CardGateState,
} from "../domain/bash-budget.ts";

const cfg = DEFAULT_BASH_BUDGET; // { budget: 3, exemptGrant: 2 }

const run = (steps: Array<boolean | undefined>): { st: BashBudgetState; verdicts: string[] } => {
	const st = bashBudgetReset();
	const verdicts = steps.map((more) => bashBudgetStep(st, more, cfg).action);
	return { st, verdicts };
};

/* ---- 三短句逐字（2026-11-26 用户定稿：工具结果 = 纯失败事实一句）---- */

test("短句① 次数维（豁免未用）：逐字，零出路零教育零工具名", () => {
	assert.equal(bashBudgetShortRejectText({ exemptUsed: false }), `未执行：本回合前台命令次数已用尽。`);
});

test("短句② 次数维（豁免后 #6 态）：逐字同句机制（豁免前后不同句，各自恒定）", () => {
	assert.equal(bashBudgetShortRejectText({ exemptUsed: true }), `未执行：本回合 bash 额度（含豁免）已全部用尽。`);
	// 同状态重试同句不加戏：多次调用输出逐字相同
	assert.equal(bashBudgetShortRejectText({ exemptUsed: true }), bashBudgetShortRejectText({ exemptUsed: true }));
});

test("短句③ 时间维：逐字（60s 默认），零出路零教育", () => {
	assert.equal(timeBudgetShortRejectText(), `未执行：本回合前台命令时间预算超限（60s）。`);
	assert.equal(timeBudgetShortRejectText({ budgetMs: 90_000, warnMs: 30_000 }), `未执行：本回合前台命令时间预算超限（90s）。`);
});

test("短句纯度：三短句不含出路/教育/工具名关键词", () => {
	const all = [bashBudgetShortRejectText({ exemptUsed: false }), bashBudgetShortRejectText({ exemptUsed: true }), timeBudgetShortRejectText()];
	for (const t of all) {
		assert.equal(t.split("\n").length, 1, "单行一句");
		for (const kw of [BASH_BUDGET_EXEMPT_TOOL, "出路", "结束本回合", "派单", "转后台", "规则", "cmd &", "详见"]) {
			assert.ok(!t.includes(kw), `短句不含「${kw}」：${t}`);
		}
	}
});

/* ---- 卡①-④状态机（状态变化才发卡；催停每状态每回合限一次）---- */

test("状态机：首现发卡、同状态重试不重发、连续第 3 次催停一次", () => {
	const g: CardGateState = { lastCardState: null, sameRejectStreak: 0, lastStopAt: 0 };
	// 次数维首拒 → 卡①
	assert.equal(cardGateStep(g, "count-first"), "count-first");
	// 同状态第 2 次 → 不重发（null）
	assert.equal(cardGateStep(g, "count-first"), null);
	// 同状态第 3 次 → 催停卡（一次）
	assert.equal(cardGateStep(g, "count-first"), "stop");
	// 第 4、5 次 → 不重发（催停已发过，每状态每回合限一次）
	assert.equal(cardGateStep(g, "count-first"), null);
	assert.equal(cardGateStep(g, "count-first"), null);
	// 状态变化（豁免用尽）→ 卡② 首现
	assert.equal(cardGateStep(g, "exempt-exhausted"), "exempt-exhausted");
	// 同状态第 2 次不重发、第 3 次催停（新状态独立计数）
	assert.equal(cardGateStep(g, "exempt-exhausted"), null);
	assert.equal(cardGateStep(g, "exempt-exhausted"), "stop");
});

/* ---- 次数维状态机（经 bashBudgetStep 全链）---- */

test("① 3 次放行：普通调用前 3 次 allow", () => {
	const { st, verdicts } = run([undefined, undefined, undefined]);
	assert.deepEqual(verdicts, ["allow", "allow", "allow"]);
	assert.equal(st.allowed, 3);
	assert.equal(st.exemptUsed, false);
});

test("② 首拒卡① + 短句①：reason 逐字 + card=count-first", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) assert.equal(bashBudgetStep(st, undefined, cfg).action, "allow");
	const v = bashBudgetStep(st, undefined, cfg);
	assert.ok(v.action === "reject");
	assert.equal(v.reason, `未执行：本回合前台命令次数已用尽。`);
	assert.equal(v.card, "count-first");
	assert.equal(st.rejects, 1);
});

test("②b 同状态重试：短句恒定不加戏、card=null 不重发；第 3 次催停", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 4; i++) bashBudgetStep(st, undefined, cfg); // 首拒在内
	const v2 = bashBudgetStep(st, undefined, cfg);
	assert.ok(v2.action === "reject");
	assert.equal(v2.reason, bashBudgetShortRejectText({ exemptUsed: false }), "同句不加戏");
	assert.equal(v2.card, null, "同状态不重发");
	const v3 = bashBudgetStep(st, undefined, cfg);
	assert.ok(v3.action === "reject");
	assert.equal(v3.card, "stop", "同状态连续拒第 3 次催停卡");
});

test("③ 调用 bash_budget_exempt：额度 +2（第 4、5 次可执行，第 6 次被拒）", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	const v = bashBudgetStep(st, true, cfg); // 调用豁免工具（不消耗执行次数）
	assert.equal(v.action, "grant");
	assert.ok(v.action === "grant");
	assert.match(v.reason, /已授予豁免/);
	assert.match(v.reason, /本回合剩余执行 2 次/);
	assert.match(v.reason, /每回合限一次/);
	assert.equal(v.reason, bashBudgetExemptGrantedText(cfg), "授予回执与域函数同源");
	assert.equal(st.exemptCount, 1);
	assert.equal(bashBudgetStep(st, undefined, cfg).action, "allow");
	assert.equal(bashBudgetStep(st, undefined, cfg).action, "allow");
	const v6 = bashBudgetStep(st, undefined, cfg);
	assert.ok(v6.action === "reject");
	assert.equal(st.allowed, 5);
	// 豁免后进入新状态：首现卡② + 短句②
	assert.equal(v6.reason, bashBudgetShortRejectText({ exemptUsed: true }), "#6 态短句②逐字");
	assert.equal(v6.card, "exempt-exhausted");
});

test("④-a 同回合第二次申请豁免：单句回执、额度不叠加、不叠卡", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, true, cfg); // 首次豁免
	const v = bashBudgetStep(st, true, cfg); // 同回合再申请
	assert.equal(v.action, "reject");
	assert.equal(v.reason, bashBudgetExemptRepeatText(), "单句回执与域函数同源");
	assert.equal(v.card, null, "卡⑤取消：重复申请不叠卡");
	assert.equal((v as { terminate?: boolean }).terminate, undefined, "重复申请不 terminate");
	assert.equal(v.reason, `豁免机会已用完（每回合 1 次），不叠加。`);
	assert.equal(st.exemptCount, 1, "不叠加");
	assert.equal(bashBudgetStep(st, undefined, cfg).action, "allow");
	assert.equal(bashBudgetStep(st, undefined, cfg).action, "allow");
	assert.equal(bashBudgetStep(st, undefined, cfg).action, "reject");
});

test("④-b 跨回合恢复：重置后豁免机会与额度复原", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, true, cfg);
	bashBudgetStep(st, true, cfg); // 重复申请单句回执
	assert.equal(st.exemptUsed, true);
	const fresh = bashBudgetReset(); // 回合边界
	assert.equal(bashBudgetStep(fresh, true, cfg).action, "grant", "新回合豁免恢复可用");
});

test("④-c 豁免尽后同状态重试：短句②恒定 + 催停一次（状态机独立于次数计数）", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, true, cfg); // 豁免用掉
	bashBudgetStep(st, undefined, cfg); // 第 4 次放行
	bashBudgetStep(st, undefined, cfg); // 第 5 次放行
	const v6 = bashBudgetStep(st, undefined, cfg); // #6 态首拒
	assert.ok(v6.action === "reject");
	assert.equal(v6.card, "exempt-exhausted");
	const v7 = bashBudgetStep(st, undefined, cfg);
	assert.ok(v7.action === "reject");
	assert.equal(v7.reason, bashBudgetShortRejectText({ exemptUsed: true }), "#6 态连续重试同句不加戏");
	assert.equal(v7.card, null);
	const v8 = bashBudgetStep(st, undefined, cfg);
	assert.ok(v8.action === "reject");
	assert.equal(v8.card, "stop", "催停卡");
	const v9 = bashBudgetStep(st, undefined, cfg);
	assert.ok(v9.action === "reject");
	assert.equal(v9.card, null, "第 4 次不重发（节奏 3/6/9）");
	assert.equal(v9.reason, v8.reason, "催停后仍同句");
	// budget-tag-retire 追加单：每再连拒 3 次重发一次（第 6 次），第 6 次同时 terminate
	const v10 = bashBudgetStep(st, undefined, cfg) as { card?: string }; // 第 5 次拒
	assert.equal(v10.card, null, "第 5 次不重发");
	const v11 = bashBudgetStep(st, undefined, cfg) as { card?: string; terminate?: boolean }; // 第 6 次拒
	assert.equal(v11.card, "stop", "第 6 次催停卡重发（3/6/9 节奏）");
	assert.equal(v11.terminate, true, "第 6 次同状态连拒 terminate 硬终止");
	const v12 = bashBudgetStep(st, undefined, cfg) as { card?: string }; // 第 7 次
	assert.equal(v12.card, null);
	const v13 = bashBudgetStep(st, undefined, cfg) as { card?: string }; // 第 8 次
	assert.equal(v13.card, null);
	const v14 = bashBudgetStep(st, undefined, cfg) as { card?: string; terminate?: boolean }; // 第 9 次
	assert.equal(v14.card, "stop", "第 9 次催停卡重发（3/6/9 节奏）");
	assert.equal(v14.terminate, true);
});

test("⑤ 回合重置：新回合（bashBudgetReset）计数、豁免与卡状态机归零", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, true, cfg);
	assert.equal(st.exemptUsed, true);
	const fresh = bashBudgetReset();
	assert.deepEqual(fresh, { allowed: 0, exemptUsed: false, exemptCount: 0, rejects: 0, lastCardState: null, sameRejectStreak: 0, lastStopAt: 0 });
	const { verdicts } = run([undefined, undefined, undefined]);
	assert.deepEqual(verdicts, ["allow", "allow", "allow"]);
});

test("⑥ worker 不受限：状态不装配（null）= 闸门不拦（接线层语义，此处锁域函数与装配判据）", () => {
	const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	assert.match(src, /seatOf\(selfTabRecordBySession\(s\.mySessionId\)\) === "worker" \? null : bashBudgetReset\(\)/, "worker 席 bashBudget 恒 null");
	const st = bashBudgetReset();
	let allowed = 0;
	for (let i = 0; i < 6; i++) {
		const v = bashBudgetStep(st, i === 3 ? true : undefined, cfg);
		if (v.action === "allow") allowed++;
	}
	assert.equal(allowed, 5, "状态机本身最多放行 3+2；worker 无状态 = 不受限（接线层 null 短路）");
});

test("⑦ 事件留痕：reject/grant 判定推动计数可见；事件载荷源码面锁（subtype=discipline-budget）", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, undefined, cfg); // 拒绝 1
	assert.equal(st.rejects, 1);
	bashBudgetStep(st, true, cfg); // 豁免授予（拒绝后仍可申请豁免——卡①出路真实有效）
	assert.equal(st.exemptCount, 1);
	assert.equal(st.allowed, 3, "豁免授予本身不消耗执行次数");
	const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	assert.match(src, /subtype: "discipline-budget"/, "事件 subtype 留痕");
	assert.match(src, /action: verdict/, "事件带 verdict（reject|exempt）");
	assert.match(src, /allowed: st\.allowed/, "事件带计数");
	assert.match(src, /exemptUsed: st\.exemptUsed/, "事件带豁免状态");
	assert.match(src, /setBashBudget/, "快照自报（看板标记数据源）");
	assert.match(src, /registerBashBudgetExemptTool/, "豁免工具注册（session_start 一次注册）");
	const core = readFileSync(join(import.meta.dirname, "..", "domain", "board", "board-render.ts"), "utf8");
	// budget-tag-retire 退役断言：代码用法零残留（SelfBudgetTag 注释里的沿革提及除外）。
	assert.doesNotMatch(core, /selfBudget\?\.bashBudgetTag/, "渲染层预算标记拼接已退役");
	assert.doesNotMatch(core, /bashBudgetTag\?/, "SelfBudgetTag 接口不再含 bashBudgetTag 字段");
});

/* ---- 卡文案内容（出路与教育全在卡里）---- */

import {
	bashBudgetCardText,
	timeBudgetCardText,
} from "../domain/bash-budget.ts";

test("卡①②④③文案逐字要点（2026-11-26 用户定稿）", () => {
	const c1 = bashBudgetCardText("count-first", cfg);
	assert.match(c1, /【bash 预算闸】本回合前台命令限 3 条已用尽。/);
	assert.match(c1, /规则：前台命令留给验收核对，实施派 tab、长命令转后台（cmd &）。/);
	assert.match(c1, new RegExp(`①调用 ${BASH_BUDGET_EXEMPT_TOOL}（本回合 \\+2 次，每回合限一次）②结束本回合，剩余工作写进回复末尾或派单。`));

	const c2 = bashBudgetCardText("exempt-exhausted", cfg);
	assert.match(c2, /【bash 预算闸】豁免已用尽，本回合 bash 已物理不可能执行——重发任何命令或变体都会被拒绝。/);
	assert.match(c2, /出路：结束本回合，把未完成工作写进回复末尾（下回合开头补做），或写任务书派给后台 tab。/);

	const c4 = bashBudgetCardText("stop", cfg);
	assert.match(c4, /【纪律提醒】预算闸已连续拒绝 3 次仍继续尝试——这违反拒不重试纪律（AGENTS\.md 硬约束 0）。/);
	assert.match(c4, /现在停止工具调用，结束本回合。/);

	const c3 = timeBudgetCardText({ budgetMs: 60_000, warnMs: 30_000 }, 61_000);
	assert.match(c3, /【时间预算闸】本回合前台命令累计运行已达 61 秒上限——每多一秒，等你回复的用户就多等一秒。/);
	assert.match(c3, /出路：耗时命令转后台（命令末尾加 &，立即返回，下回合取结果），或写任务书派单。/);
});

/* ---- 时间维（2026-11-23 拍板补装；2026-11-26 卡③状态化）---- */

import {
	DEFAULT_TIME_BUDGET,
	isBackgroundedCommand,
	resolveTimeBudgetConfig,
	timeBudgetRecord,
	timeBudgetReset,
	timeBudgetStep,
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
	assert.equal(timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET).action, "allow");
	assert.equal(timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET).action, "allow");
});

test("⏱② 60s 硬顶：首拒短句③ + 卡③；同状态重试不重发、第 3 次催停", () => {
	const st = timeBudgetReset();
	timeBudgetRecord(st, 61_000);
	const v = timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET);
	assert.equal(v.action, "reject");
	assert.ok(v.action === "reject");
	assert.equal(v.reason, `未执行：本回合前台命令时间预算超限（60s）。`, "时间短句③逐字");
	assert.equal(v.card, "time", "卡③首现");
	// 同状态重试
	const v2 = timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET);
	assert.ok(v2.action === "reject");
	assert.equal(v2.reason, v.reason, "同句不加戏");
	assert.equal(v2.card, null, "同状态不重发");
	const v3 = timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET);
	assert.ok(v3.action === "reject");
	assert.equal(v3.card, "stop", "同状态连续拒第 3 次催停");
	const v4 = timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET);
	assert.ok(v4.action === "reject");
	assert.equal(v4.card, null, "催停每状态每回合限一次");
});

test("⏱③ & 后台命令不计入：isBackgroundedCommand 判定 + 后台命令不触闸", () => {
	assert.equal(isBackgroundedCommand("sleep 300 &"), true);
	assert.equal(isBackgroundedCommand("npm test > log 2>&1 &"), true);
	assert.equal(isBackgroundedCommand('echo "a & b"'), false, "引号内的 & 非后台符");
	assert.equal(isBackgroundedCommand("sleep 5"), false);
	assert.equal(isBackgroundedCommand("a && b"), false, "&& 不是后台符");
	const st = timeBudgetReset();
	timeBudgetRecord(st, 61_000);
	const v = timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET);
	assert.equal(v.action, "reject", "状态机本身仍拒——后台豁免在接线层（bg 跳过闸门）");
});

test("⏱④ 两维独立互不干扰：次数预算尽不触发时间维；时间预算尽不影响次数状态", () => {
	const bs = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(bs, undefined, cfg);
	assert.equal(bashBudgetStep(bs, undefined, cfg).action, "reject");
	const ts = timeBudgetReset();
	assert.equal(timeBudgetStep(ts, ts.frontMs, DEFAULT_TIME_BUDGET).action, "allow");
	timeBudgetStep(ts, 61_000, DEFAULT_TIME_BUDGET);
	assert.equal(bs.allowed, 3, "次数维计数不受时间维影响");
});

test("⏱⑤ 豁免不解时间锁：bash_budget_exempt 只买次数额度，时间维无豁免参数", () => {
	const st = timeBudgetReset();
	timeBudgetRecord(st, 61_000);
	const bs = bashBudgetReset();
	assert.equal(bashBudgetStep(bs, true, cfg).action, "grant");
	assert.equal(timeBudgetStep(st, st.frontMs, DEFAULT_TIME_BUDGET).action, "reject");
});

test("⏱⑥ 记账与重置：timeBudgetRecord 只累计正数；回合重置归零（含卡状态机）", () => {
	const st = timeBudgetReset();
	timeBudgetRecord(st, 5_000);
	timeBudgetRecord(st, 0);
	timeBudgetRecord(st, -1);
	assert.equal(st.frontMs, 5_000);
	const fresh = timeBudgetReset();
	assert.deepEqual(fresh, { frontMs: 0, warned: false, rejects: 0, lastCardState: null, sameRejectStreak: 0, lastStopAt: 0 });
});

test("⏱⑦ env 配置解析：PI_PPS_TURN_TIME_BUDGET_MS/WARN_MS 可调，warn>budget 钳位", () => {
	const c1 = resolveTimeBudgetConfig({ PI_PPS_TURN_TIME_BUDGET_MS: "120000", PI_PPS_TURN_TIME_WARN_MS: "45000" });
	assert.deepEqual(c1, { budgetMs: 120_000, warnMs: 45_000 });
	const c2 = resolveTimeBudgetConfig({ PI_PPS_TURN_TIME_BUDGET_MS: "10000", PI_PPS_TURN_TIME_WARN_MS: "99999" });
	assert.equal(c2.warnMs, 10_000, "warn > budget 钳到 budget");
	const c3 = resolveTimeBudgetConfig({ PI_PPS_TURN_TIME_BUDGET_MS: "bogus" });
	assert.deepEqual(c3, DEFAULT_TIME_BUDGET, "坏值回退默认");
});

test("⏱⑧ 警戒文案与短句纯度：warn 保留教育（警戒不拦不属工具结果拒绝面）", () => {
	assert.match(timeBudgetWarnText(DEFAULT_TIME_BUDGET, 30_000), /30s/);
	const short = timeBudgetShortRejectText();
	assert.doesNotMatch(short, /出路|转后台|派单/);
});

/* ---- 接线形态（handlers 源码面锁）---- */

test("⑧ 旧机制零残留：五段全文文案函数 / 详见系统纪律卡短拒已退役（grep 断言）", () => {
	const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	const dom = readFileSync(join(import.meta.dirname, "..", "domain", "bash-budget.ts"), "utf8");
	assert.doesNotMatch(dom, /bashBudgetRejectText/, "五段全文分发函数已退役");
	assert.doesNotMatch(dom, /timeBudgetRejectText/, "旧时间维全文函数已退役");
	assert.doesNotMatch(dom, /此命令未执行：本回合前台命令次数已用完。详见系统纪律卡。/, "旧短拒形态已退役");
	assert.doesNotMatch(src, /more: true/, "handlers 无 more 参数路径");
	assert.match(src, /event\.toolName === "bash"\) \{/, "bash 拦截面无条件");
});

test("⑨ bash_budget_exempt 工具形态：一句话描述、无参数 schema、session_start 注册、isError:false 绿色授予", () => {
	const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	const m = src.match(/name: BASH_BUDGET_EXEMPT_TOOL,[\s\S]*?parameters: Type\.Object\(\{\}\),/);
	assert.ok(m, "工具注册存在且无参数 schema");
	assert.match(m[0], /仅在拒绝文案要求时调用/, "description 一句话（含调用时机）");
	// execute 面：授予 isError:false（绿色）；重复申请 isError:true（红色——失败请求，
	// budget-tag-retire 追加单 2026-11-27 用户拍板）
	const exec = src.match(/execute: async \(\) => \{[\s\S]*?isError: false[\s\S]*?\},\n\t\t\} as never\)/) ?? src.match(/registerBashBudgetExemptTool[\s\S]{0,2000}/)![0];
	assert.match(src, /bashBudgetExemptRepeatText\(\) }\], isError: true } as never/, "重复申请回执 isError:true（红色失败）");
	assert.match(src, /text: v\.reason }\], isError: false } as never/, "授予回执 isError:false（绿色不变）");
	assert.match(src, /s\.bashBudget = seatOf[\s\S]{0,200}registerBashBudgetExemptTool\(pi\);/, "session_start 装配后立即注册");
	// 拦截面豁免分支退役：不 block、不授予
	const intercept = src.match(/if \(s\.bashBudget && event\.toolName === BASH_BUDGET_EXEMPT_TOOL\) \{[\s\S]{0,60}?\n\t\t\}/)![0];
	assert.ok(!intercept.includes("bashBudgetStep"), "拦截面不再做授予判定（execute 单一职责）");
	assert.ok(!intercept.includes("block: true"), "拦截面豁免分支不 block（红色误导修除）");
});

test("⑩-a terminate 硬终止接线（budget-tag-retire 追加单 2026-11-27）：第 6 次同状态连拒带 terminate:true + 收尾指令排队（triggerTurn:true）+ 事件留痕 mark", () => {
	const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	const dom = readFileSync(join(import.meta.dirname, "..", "domain", "bash-budget.ts"), "utf8");
	// 域函数：第 6 次同状态连拒 terminate（节奏断言已在 ④-c 覆盖）；收尾指令文案在域函数
	assert.match(dom, /budgetTerminateFollowUpText/, "收尾指令文案域函数在场");
	assert.match(dom, /本回合因反复预算违规已被强制终止。请直接输出对用户的回复：说明剩余工作与下一步（不要调用任何工具）。/, "收尾指令逐字");
	// 接线：拦截返回带 terminate + 收尾指令经 sendMessage(triggerTurn:true) 排队
	assert.ok(src.includes("...(rv.terminate ? { terminate: true } : {})"), "拦截返回带 terminate:true（policyEnforcer 同款结构）");
	assert.match(src, /content: budgetTerminateFollowUpText\(\)[\s\S]{0,200}triggerTurn: true/, "terminate 后收尾指令经排队消息触发新回合（终止不静默）");
	// 通道取舍留痕：注释写明 terminate 语义与 sendMessage 通道选择
	assert.match(src, /terminate 硬终止不静默/, "通道取舍注释在场");
	// 事件留痕：terminate 落 discipline-budget（含 streak/mark）
	assert.match(src, /emitBashBudgetEvent\("reject", s\.bashBudget, input\?\.command, "terminate"\)/, "terminate 落 discipline-budget 事件");
	assert.ok(src.includes("...(mark ? { mark } : {})"), "事件载荷带 mark（terminate）");
	assert.ok(src.includes("...(st.sameRejectStreak ? { streak: st.sameRejectStreak } : {})"), "事件载荷带 streak 计数");
});

test("⑩ 呈现形态终态（2026-11-26 职责分离）：短拒逐字 + 卡状态变化才发（card null 才不发卡）", () => {
	const handlers = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");

	// 次数维：短拒 reason 来自 bashBudgetShortRejectText(状态)，卡按 v.card 判
	assert.match(handlers, /if \(rv\.card\) \{[\s\S]{0,600}bashBudgetCardText\(rv\.card!, s\.bashBudgetConfig\)[\s\S]{0,300}triggerTurn: false/, "次数维卡按状态机 v.card 状态变化才发");
	assert.match(handlers, /bashBudgetShortRejectText\(s\.bashBudget\)/, "次数维短拒带豁免状态（三短句分发）");
	// 时间维同构
	assert.match(handlers, /if \(tv\.card\) \{[\s\S]{0,600}timeBudgetCardText\(s\.timeBudgetConfig, frontMs\)[\s\S]{0,300}triggerTurn: false/, "时间维卡按状态机 tv.card 状态变化才发");
	assert.match(handlers, /timeBudgetShortRejectText\(s\.timeBudgetConfig\)/, "时间维短拒带配置");

	// 同一事件不双发：每个拒绝分支至多一次 sendMessage
	const countBranch = handlers.match(/emitBashBudgetEvent\("reject"[\s\S]{0,900}?bashBudgetShortRejectText\(s\.bashBudget\)/)![0];
	assert.equal(countBranch.match(/MSG_DISCIPLINE_NOTICE/g)?.length, 1, "次数维拒绝分支单卡不双发");
	const timeBranch = handlers.match(/emitTimeBudgetEvent\("time-reject"[\s\S]{0,900}?timeBudgetShortRejectText\(s\.timeBudgetConfig\)/)![0];
	assert.equal(timeBranch.match(/MSG_DISCIPLINE_NOTICE/g)?.length, 1, "时间维拒绝分支单卡不双发");
});
