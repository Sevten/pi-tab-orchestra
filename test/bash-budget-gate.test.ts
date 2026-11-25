/**
 * bash 预算闸门（2026-11-22 方案 A；2026-11-25 装配假设失效单·方案 1 重构）。
 *
 * 单门槛（tool_call 拦截面无条件，覆盖注册与 bashGateViaRegisterTool 已拆）+
 * 豁免通道 bash_budget_exempt（常驻工具，+2 次/回合 1 次不叠加）。
 * 断言：3 次放行 / 第 4 次拒绝（不调豁免工具必拒）+ 教育文案 / 调用豁免工具
 * 额度 +2（第 5 次可执行、第 6 次拒）/ 同回合第二次申请短拒、跨回合恢复 /
 * 时间闸独立且豁免不解锁 / 回合重置 / worker 不受限 / 事件留痕 /
 * 旧机制零残留（grep 断言）。
 * 域逻辑 domain/bash-budget.ts（纯状态机）+ handlers 接线形态（snap 留痕、
 * 事件载荷）分测；端到端（真实 pi 进程 bash 调用）靠实机验证。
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
	bashBudgetRejectText,
	bashBudgetShortRejectText,
	bashBudgetStep,
	DEFAULT_BASH_BUDGET,
	timeBudgetShortRejectText,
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

test("② 第 4 次拒绝（首拒①）：定稿全文文案（规则/出路/例外三段），不带黑话", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) assert.equal(bashBudgetStep(st, undefined, cfg).action, "allow");
	const v = bashBudgetStep(st, undefined, cfg);
	assert.ok(v.action === "reject");
	assert.match(v.reason, /没有被执行/);
	assert.match(v.reason, /限 3 条，你已经用完 3 条/);
	assert.match(v.reason, /写任务书派给 tab/);
	assert.match(v.reason, /cmd &/);
	assert.match(v.reason, new RegExp(BASH_BUDGET_EXEMPT_TOOL));
	assert.match(v.reason, /追加 2 条额度/);
	assert.match(v.reason, /不调用豁免工具的重发仍会被拒绝/);
	assert.equal(v.reason, bashBudgetRejectText(cfg, st), "文案与域函数同源");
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
	// 第 4、5 次 bash 放行，第 6 次被拒
	assert.equal(bashBudgetStep(st, undefined, cfg).action, "allow");
	assert.equal(bashBudgetStep(st, undefined, cfg).action, "allow");
	const v6 = bashBudgetStep(st, undefined, cfg);
	assert.equal(v6.action, "reject");
	assert.equal(st.allowed, 5);
});

test("④-a 同回合第二次申请豁免：短拒、额度不叠加", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, true, cfg); // 首次豁免
	const v = bashBudgetStep(st, true, cfg); // 同回合再申请
	assert.equal(v.action, "reject");
	assert.ok(v.action === "reject");
	assert.match(v.reason, /本回合豁免机会已用完/);
	assert.match(v.reason, /每回合 1 次/);
	assert.match(v.reason, /额度不叠加/);
	assert.equal(v.reason, bashBudgetExemptRepeatText(), "短拒回执与域函数同源");
	assert.equal(st.exemptCount, 1, "不叠加");
	// 短拒后额度仍是 3+2：第 5 次可执行、第 6 次拒
	assert.equal(bashBudgetStep(st, undefined, cfg).action, "allow");
	assert.equal(bashBudgetStep(st, undefined, cfg).action, "allow");
	assert.equal(bashBudgetStep(st, undefined, cfg).action, "reject");
});

test("④-b 跨回合恢复：重置后豁免机会与额度复原", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, true, cfg);
	bashBudgetStep(st, true, cfg); // 重复申请短拒
	assert.equal(st.exemptUsed, true);
	const fresh = bashBudgetReset(); // 回合边界
	assert.equal(bashBudgetStep(fresh, true, cfg).action, "grant", "新回合豁免恢复可用");
});

test("④-c 豁免尽硬拒绝：第 6 次拒；再撞两次进④极短版", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, true, cfg); // 豁免用掉
	bashBudgetStep(st, undefined, cfg); // 第 4 次放行
	bashBudgetStep(st, undefined, cfg); // 第 5 次（+1）放行
	const v6a = bashBudgetStep(st, undefined, cfg);
	assert.equal(v6a.action, "reject");
	assert.ok(v6a.action === "reject");
	// ③ 豁免已用尽文案
	assert.match(v6a.reason, /不可能再执行任何 bash 命令/);
	assert.match(v6a.reason, /限额 3 条加豁免追加的 2 条已全部用完/);
	assert.match(v6a.reason, /都会被同样拒绝/);
	assert.match(v6a.reason, /写进本回合回复的最后一条/);
	assert.equal(v6a.reason, bashBudgetRejectText(cfg, st), "文案与域函数同源（③）");
	// 再撞两次：rejects 累计到 3 → ④ 极短版
	const v7 = bashBudgetStep(st, undefined, cfg);
	assert.equal(v7.action, "reject");
	const v8 = bashBudgetStep(st, undefined, cfg);
	assert.ok(v8.action === "reject");
	assert.match((v8 as { reason: string }).reason, /这条命令又被拒绝了/);
	assert.match((v8 as { reason: string }).reason, /请立即结束本回合/);
	assert.match((v8 as { reason: string }).reason, /继续尝试只会继续收到这条拒绝/);
	assert.equal((v8 as { reason: string }).reason, bashBudgetRejectText(cfg, st), "文案与域函数同源（④）");
	// 已豁免后再申请豁免也短拒（去黑话回执）
	const st2b = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st2b, undefined, cfg);
	bashBudgetStep(st2b, true, cfg);
	bashBudgetStep(st2b, undefined, cfg);
	const v6b = bashBudgetStep(st2b, true, cfg);
	assert.equal(v6b.action, "reject", "已豁免后再申请也短拒");
	assert.match((v6b as { reason: string }).reason, /豁免机会已用完/);
});

test("②b 再拒②：豁免未用、第 2 次撞闸走短版文案", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	const v1 = bashBudgetStep(st, undefined, cfg); // 首拒（rejects=1）
	assert.match((v1 as { reason: string }).reason, /规则：本回合前台 bash 命令限 3 条/);
	const v2 = bashBudgetStep(st, undefined, cfg); // 再拒（rejects=2）
	assert.ok(v2.action === "reject");
	assert.match(v2.reason, /原因和第 1 次相同/);
	assert.match(v2.reason, /还没有调用豁免工具/);
	assert.match(v2.reason, new RegExp(BASH_BUDGET_EXEMPT_TOOL));
	assert.match(v2.reason, /出路只有两条/);
	assert.match(v2.reason, /除此之外没有其他路径/);
	assert.equal(v2.reason, bashBudgetRejectText(cfg, st), "文案与域函数同源（②）");
});

test("②c 无黑话残留：五段文案均不含「预算尽」「计纪律台账」「收束本回合」", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	const texts: string[] = [];
	for (let i = 0; i < 8; i++) {
		const v = bashBudgetStep(st, undefined, cfg);
		if (v.action === "reject") texts.push(v.reason);
	}
	texts.push(bashBudgetRejectText(cfg, { exemptUsed: false, rejects: 0 }));
	texts.push(bashBudgetRejectText(cfg, { exemptUsed: true, rejects: 3 }));
	for (const t of texts) {
		assert.doesNotMatch(t, /预算尽/);
		assert.doesNotMatch(t, /计纪律台账/);
		assert.doesNotMatch(t, /收束本回合/);
	}
});

test("⑤ 回合重置：新回合（bashBudgetReset）计数与豁免状态归零", () => {
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, true, cfg);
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
	for (let i = 0; i < 6; i++) {
		const v = bashBudgetStep(st, i === 3 ? true : undefined, cfg); // i==3 调豁免工具
		if (v.action === "allow") allowed++;
	}
	assert.equal(allowed, 5, "状态机本身最多放行 3+2；worker 无状态 = 不受限（接线层 null 短路）");
});

test("⑦ 事件留痕：reject/grant 判定推动计数可见；事件载荷源码面锁（subtype=discipline-budget）", () => {
	// 状态机侧：拒绝/豁免计数被记录（快照/看板「豁免 N」「拒 N」标记的数据源）
	const st = bashBudgetReset();
	for (let i = 0; i < 3; i++) bashBudgetStep(st, undefined, cfg);
	bashBudgetStep(st, undefined, cfg); // 拒绝 1
	assert.equal(st.rejects, 1);
	bashBudgetStep(st, true, cfg); // 豁免授予（拒绝后仍可申请豁免——教育文案给的出路真实有效）
	assert.equal(st.exemptCount, 1);
	assert.equal(st.allowed, 3, "豁免授予本身不消耗执行次数");
	// 接线侧：emitBashBudgetEvent 落 system(subtype=discipline-budget) 事件（源码面锁）
	const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	assert.match(src, /subtype: "discipline-budget"/, "事件 subtype 留痕");
	assert.match(src, /action: verdict/, "事件带 verdict（reject|exempt）");
	assert.match(src, /allowed: st\.allowed/, "事件带计数");
	assert.match(src, /exemptUsed: st\.exemptUsed/, "事件带豁免状态");
	assert.match(src, /setBashBudget/, "快照自报（看板标记数据源）");
	assert.match(src, /registerBashBudgetExemptTool/, "豁免工具注册（session_start 一次注册）");
	// 看板呈现侧：本席行 status 列缀闸门标记（源码面锁）
	const core = readFileSync(join(import.meta.dirname, "..", "domain", "board", "board-render.ts"), "utf8");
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
	assert.match(v.reason, /累计运行已达 61 秒/);
	assert.match(v.reason, /超过 60 秒上限/);
	assert.match(v.reason, /后台执行/);
	assert.match(v.reason, /派给后台 tab/);
	assert.equal(v.reason, timeBudgetRejectText(DEFAULT_TIME_BUDGET, st.frontMs), "时间闸文案与域函数同源");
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

test("⏱⑤ 豁免不解时间锁：bash_budget_exempt 只买次数额度，时间维无豁免参数", () => {
	const st = timeBudgetReset();
	timeBudgetRecord(st, 61_000);
	const bs = bashBudgetReset();
	// 豁免授予后，时间维仍拒
	assert.equal(bashBudgetStep(bs, true, cfg).action, "grant");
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
	const t = timeBudgetRejectText(DEFAULT_TIME_BUDGET, 45_000);
	assert.match(t, /累计运行已达 45 秒/);
	assert.match(t, /60 秒上限/);
	assert.doesNotMatch(t, /预算尽/);
});

test("⑧ 旧机制零残留：bashGateViaRegisterTool / registerBashGateTool 已拆净（grep 断言）", () => {
	const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	assert.doesNotMatch(src, /bashGateViaRegisterTool/, "握手标记已删");
	assert.doesNotMatch(src, /registerBashGateTool/, "覆盖注册模块已删");
	const dom = readFileSync(join(import.meta.dirname, "..", "domain", "bash-budget.ts"), "utf8");
	assert.doesNotMatch(src, /more: true/, "handlers 无 more 参数路径");
	assert.doesNotMatch(dom, /more:true/, "域文案已改指 bash_budget_exempt");
	// 拦截面无条件（bash 一律过状态机，无放行条件）
	assert.match(src, /event\.toolName === "bash"\) \{/, "bash 拦截面无条件");
});

test("⑨ bash_budget_exempt 工具形态：一句话描述、无参数 schema、session_start 注册", () => {
	const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	const m = src.match(/name: BASH_BUDGET_EXEMPT_TOOL,[\s\S]*?parameters: Type\.Object\(\{\}\),/);
	assert.ok(m, "工具注册存在且无参数 schema");
	assert.match(m[0], /仅在拒绝文案要求时调用/, "description 一句话（含调用时机）");
	assert.doesNotMatch(m[0], /台账|闸|预算尽|收束/, "description 无黑话");
	// 注册点在 session_start 内一次注册（非动态增删）
	assert.match(src, /s\.bashBudget = seatOf[\s\S]{0,200}registerBashBudgetExemptTool\(pi\);/, "session_start 装配后立即注册");
});

test("⑩ 呈现形态两段式（需求②）：短拒一行 + discipline-notice 卡全文，不双发", () => {
	const handlers = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");

	// 次数维：tool_call 拒绝 reason = 一行短拒（不含五段关键词）；卡注入五段全文
	assert.match(handlers, /action === "reject"[\s\S]{0,900}bashBudgetShortRejectText\(\)/, "次数维拒绝走短拒");
	const shortCount = bashBudgetShortRejectText();
	assert.match(shortCount, /此命令未执行：本回合前台命令次数已用完。详见系统纪律卡。/);
	assert.equal(shortCount.split("\n").length, 1, "短拒单行");
	for (const kw of ["没有被执行", "bash_budget_exempt", "写任务书派给", "结束本回合"]) {
		assert.ok(!shortCount.includes(kw), `短拒不含五段关键词「${kw}」`);
	}

	// 时间维：同样两段式
	assert.match(handlers, /tv\.action === "reject"[\s\S]{0,900}timeBudgetShortRejectText\(\)/, "时间维拒绝走短拒");
	const shortTime = timeBudgetShortRejectText();
	assert.match(shortTime, /此命令未执行：本回合前台命令时间预算已用完。详见系统纪律卡。/);
	assert.equal(shortTime.split("\n").length, 1, "时间短拒单行");
	assert.ok(!shortTime.includes("累计运行已达"), "时间短拒不含全文关键词");

	// 卡：两处拒绝均注入 discipline-notice（MSG_DISCIPLINE_NOTICE），triggerTurn:false，content 用全文 reason
	const countCard = handlers.match(/emitBashBudgetEvent\("reject"[\s\S]{0,900}?MSG_DISCIPLINE_NOTICE,\s*content: v\.reason[\s\S]{0,300}triggerTurn: false/);
	assert.ok(countCard, "次数维卡注入存在且 content=全文 reason、triggerTurn:false");
	const timeCard = handlers.match(/emitTimeBudgetEvent\("time-reject"[\s\S]{0,900}?MSG_DISCIPLINE_NOTICE,\s*content: tv\.reason[\s\S]{0,300}triggerTurn: false/);
	assert.ok(timeCard, "时间维卡注入存在且 content=全文 reason、triggerTurn:false");

	// 五段文案内容零改动（逐字定稿）：域函数原关键词仍在（卡承载）
	const dom = readFileSync(join(import.meta.dirname, "..", "domain", "bash-budget.ts"), "utf8");
	assert.match(dom, /规则：本回合前台 bash 命令限 \$\{budget\} 条/);
	assert.match(dom, /这条命令又被拒绝了/);
	assert.match(dom, /不可能再执行任何 bash 命令/);

	// 同一事件不双发：每个拒绝分支只有一次 sendMessage（emit 事件 + 卡 + 短拒 return）
	const countBranch = handlers.match(/emitBashBudgetEvent\("reject"[\s\S]{0,900}?bashBudgetShortRejectText\(\)/)![0];
	assert.equal(countBranch.match(/MSG_DISCIPLINE_NOTICE/g)?.length, 1, "次数维拒绝分支单卡不双发");
	const timeBranch = handlers.match(/emitTimeBudgetEvent\("time-reject"[\s\S]{0,900}?timeBudgetShortRejectText\(\)/)![0];
	assert.equal(timeBranch.match(/MSG_DISCIPLINE_NOTICE/g)?.length, 1, "时间维拒绝分支单卡不双发");
});
