import { test } from "node:test";
import assert from "node:assert/strict";
import {
	OriginBudget,
	DEFAULT_ORIGIN_BUDGET,
	parseOriginBudgetConfig,
	resolveOriginBudget,
	type OriginBudgetConfig,
} from "../origin-budget.ts";

const cfg = (over: Partial<OriginBudgetConfig> = {}) => ({ ...DEFAULT_ORIGIN_BUDGET, ...over });

/* ------------------------------- 计数 ------------------------------- */

test("计数：长动作（bash/edit/write）计数，轻只读（read/grep/ls）不计", () => {
	const b = new OriginBudget(cfg());
	// 轻只读一律 null：不计数不拦截
	for (const t of ["read", "grep", "find", "ls", "tab_status", "switch_project"]) {
		for (let i = 0; i < 20; i++) assert.equal(b.onToolCall(t), null, `${t} should not count`);
	}
	// 长动作返回 allow
	assert.deepEqual(b.onToolCall("bash"), { kind: "allow" });
	assert.deepEqual(b.onToolCall("edit"), { kind: "allow" });
	assert.deepEqual(b.onToolCall("write"), { kind: "allow" });
});

test("计数：codemode 嵌套子调用不计数（父调用已计）", () => {
	const b = new OriginBudget(cfg({ softThreshold: 1, hardThreshold: 3 }));
	assert.deepEqual(b.onToolCall("bash", { nested: true }), null);
	assert.deepEqual(b.onToolCall("bash", { nested: true }), null);
	// 嵌套的没算进来，第 1 次真实长动作仍放行
	assert.deepEqual(b.onToolCall("bash"), { kind: "allow" });
});

/* ------------------------------ 软阈值 ------------------------------ */

test("软阈值：第 3 次起在工具结果尾部附提醒，之前不附", () => {
	const b = new OriginBudget(cfg()); // soft=3 hard=6
	b.onToolCall("bash");
	assert.equal(b.onToolResult("bash"), null); // 第 1 次：无提醒
	b.onToolCall("bash");
	assert.equal(b.onToolResult("bash"), null); // 第 2 次：无提醒
	b.onToolCall("edit");
	const note = b.onToolResult("edit"); // 第 3 次：附提醒
	assert.ok(note && note.includes("3") && note.includes("switch_project"));
	b.onToolCall("write");
	assert.ok(b.onToolResult("write")?.includes("4")); // 第 4 次仍提醒（计数递增）
});

test("软提醒只加长动作工具的结果，轻只读不加", () => {
	const b = new OriginBudget(cfg());
	b.onToolCall("bash");
	b.onToolCall("bash");
	b.onToolCall("bash"); // 3 次
	b.onToolResult("bash");
	assert.equal(b.onToolResult("read"), null); // read 不是长动作，不附提醒
});

/* ------------------------------ 硬阈值 ------------------------------ */

test("硬阈值：第 6 次长动作 block，前 5 次已执行；reason 含派遣指引", () => {
	const b = new OriginBudget(cfg()); // soft=3 hard=6
	for (let i = 1; i <= 5; i++) assert.deepEqual(b.onToolCall("bash"), { kind: "allow" }, `call ${i}`);
	const d = b.onToolCall("bash"); // 第 6 次
	assert.equal(d?.kind, "block");
	assert.ok(d.kind === "block");
	assert.ok(d.reason.includes("回合预算耗尽"));
	assert.ok(d.reason.includes("switch_project"));
	assert.ok(d.reason.includes("用户"));
	// 后续继续 block
	assert.equal(b.onToolCall("edit")?.kind, "block");
});

test("硬阈值可配：soft=2 hard=4", () => {
	const b = new OriginBudget(cfg({ softThreshold: 2, hardThreshold: 4 }));
	assert.deepEqual(b.onToolCall("bash"), { kind: "allow" });
	assert.deepEqual(b.onToolCall("bash"), { kind: "allow" });
	assert.ok(b.onToolResult("bash")); // 第 2 次起软提醒
	assert.equal(b.onToolCall("bash")?.kind, "allow"); // 第 3 次放行
	assert.equal(b.onToolCall("bash")?.kind, "block"); // 第 4 次 block
});

/* ---------------------------- 防死锁放行 ---------------------------- */

test("防死锁：连续 block 达 3 次后自动放行并如实提示，本回合后续不再拦", () => {
	const b = new OriginBudget(cfg()); // hard=6 maxConsecutiveBlocks=3
	for (let i = 1; i <= 5; i++) b.onToolCall("bash");
	assert.equal(b.onToolCall("bash")?.kind, "block"); // 第 6 次 block（连续 1）
	assert.equal(b.onToolCall("bash")?.kind, "block"); // 连续 2
	assert.equal(b.onToolCall("bash")?.kind, "block"); // 连续 3
	const r = b.onToolCall("bash"); // 第 4 次尝试：放行
	assert.equal(r?.kind, "release");
	assert.ok(r.kind === "release" && r.note.includes("连续拦截 3 次") && r.note.includes("死锁"));
	// 放行提示挂到该次工具结果尾部
	const note = b.onToolResult("bash");
	assert.ok(note && note.includes("连续拦截 3 次") && note.includes("死锁"));
	// 本回合后续长动作不再拦（防死锁持续到回合结束）
	assert.equal(b.onToolCall("bash")?.kind, "allow");
	assert.equal(b.onToolCall("edit")?.kind, "allow");
});

test("防死锁：maxConsecutiveBlocks 可配（=1 时第 2 次撞墙即放行）", () => {
	const b = new OriginBudget(cfg({ softThreshold: 1, hardThreshold: 2, maxConsecutiveBlocks: 1 }));
	assert.deepEqual(b.onToolCall("bash"), { kind: "allow" }); // 第 1 次执行
	assert.equal(b.onToolCall("bash")?.kind, "block"); // 连续 1 达上限
	assert.equal(b.onToolCall("bash")?.kind, "release"); // 下一次尝试放行
});

/* ------------------------------ 回合清零 ------------------------------ */

test("回合清零：onInput 后计数、连续 block、放行态全部复位", () => {
	const b = new OriginBudget(cfg());
	for (let i = 1; i <= 5; i++) b.onToolCall("bash");
	assert.equal(b.onToolCall("bash")?.kind, "block"); // 连续 1
	b.onInput(); // 新回合
	// 新回合从 0 重新计：前 5 次放行
	for (let i = 1; i <= 5; i++) assert.deepEqual(b.onToolCall("bash"), { kind: "allow" }, `turn2 call ${i}`);
	assert.equal(b.onToolCall("bash")?.kind, "block"); // 第 6 次才拦（连续计数也复位了）
});

test("回合清零：上一回合 bypassed 不延续到新回合", () => {
	const b = new OriginBudget(cfg({ softThreshold: 1, hardThreshold: 2, maxConsecutiveBlocks: 1 }));
	b.onToolCall("bash"); // 执行 1 次
	assert.equal(b.onToolCall("bash")?.kind, "block"); // 连续 1 达上限
	assert.equal(b.onToolCall("bash")?.kind, "release"); // 放行
	assert.equal(b.onToolCall("bash")?.kind, "allow"); // bypassed 期间放行
	b.onInput();
	assert.equal(b.onToolCall("bash")?.kind, "allow"); // 新回合重新计：第 1 次放行
	assert.equal(b.onToolCall("bash")?.kind, "block"); // 第 2 次又拦（bypass 不复存在）
});

/* ------------------------------ 配置解析 ------------------------------ */

test("parseOriginBudgetConfig：默认值与合法覆盖", () => {
	const r = parseOriginBudgetConfig({});
	assert.ok("config" in r && r.config.softThreshold === 3 && r.config.hardThreshold === 6);
	assert.ok("config" in r && r.config.enabled === true);
	assert.deepEqual("config" in r && r.config.longTools, ["bash", "edit", "write"]);
	const r2 = parseOriginBudgetConfig({ softThreshold: 5, hardThreshold: 10, longTools: ["bash"], maxConsecutiveBlocks: 2 });
	assert.ok("config" in r2 && r2.config.softThreshold === 5 && r2.config.hardThreshold === 10 && r2.config.longTools.length === 1);
});

test("parseOriginBudgetConfig：非法配置返回 error", () => {
	assert.ok("error" in parseOriginBudgetConfig(null));
	assert.ok("error" in parseOriginBudgetConfig([]));
	assert.ok("error" in parseOriginBudgetConfig({ enabled: "yes" }));
	assert.ok("error" in parseOriginBudgetConfig({ softThreshold: 0 }));
	assert.ok("error" in parseOriginBudgetConfig({ softThreshold: 1.5 }));
	assert.ok("error" in parseOriginBudgetConfig({ softThreshold: 6, hardThreshold: 6 })); // hard 必须 > soft
	assert.ok("error" in parseOriginBudgetConfig({ softThreshold: 7, hardThreshold: 3 }));
	assert.ok("error" in parseOriginBudgetConfig({ longTools: [] }));
	assert.ok("error" in parseOriginBudgetConfig({ longTools: ["bash", ""] }));
});

test("resolveOriginBudget：无来源=不启用（场地开关关闭）", () => {
	const r = resolveOriginBudget({});
	assert.equal(r.config, null);
	assert.deepEqual(r.warnings, []);
});

test("resolveOriginBudget：enabled:false 显式关闭", () => {
	const r = resolveOriginBudget({ fileRaw: JSON.stringify({ enabled: false }) });
	assert.equal(r.config, null);
});

test("resolveOriginBudget：文件为场地正本，env 整体覆盖", () => {
	const file = JSON.stringify({ softThreshold: 3, hardThreshold: 6 });
	const env = JSON.stringify({ softThreshold: 10, hardThreshold: 20 });
	const both = resolveOriginBudget({ fileRaw: file, envRaw: env });
	assert.ok(both.config && both.config.softThreshold === 10 && both.config.hardThreshold === 20);
	const onlyFile = resolveOriginBudget({ fileRaw: file });
	assert.ok(onlyFile.config && onlyFile.config.softThreshold === 3);
});

test("resolveOriginBudget：非法来源如实警告并回落", () => {
	const good = JSON.stringify({ softThreshold: 4, hardThreshold: 8 });
	const r = resolveOriginBudget({ fileRaw: good, envRaw: "{ not json" });
	assert.ok(r.warnings.some((w) => w.includes("env")));
	assert.ok(r.config && r.config.softThreshold === 4); // 回落到文件
	const r2 = resolveOriginBudget({ fileRaw: good, envRaw: JSON.stringify({ softThreshold: 9, hardThreshold: 2 }) });
	assert.ok(r2.warnings.some((w) => w.includes("env")));
	assert.ok(r2.config && r2.config.softThreshold === 4); // 非法 env 忽略，文件仍生效
});

test("场地开关关闭时不拦截：config=null 时调用方不建 OriginBudget，一切照常", () => {
	// 无配置 → resolveOriginBudget 返回 null → index.ts 不实例化 OriginBudget →
	// 长动作调用无从计数。这里验证 null 配置下确实拿不到执行器（等价于零拦截）。
	const r = resolveOriginBudget({});
	assert.equal(r.config, null);
	// 对照：启用后第 6 次确实 block（证明拦截只来自配置存在）
	const on = resolveOriginBudget({ fileRaw: JSON.stringify({}) });
	assert.ok(on.config);
	const b = new OriginBudget(on.config!);
	for (let i = 1; i <= 5; i++) b.onToolCall("bash");
	assert.equal(b.onToolCall("bash")?.kind, "block");
});

test("summary 透出回合内计数", () => {
	const b = new OriginBudget(cfg());
	b.onToolCall("bash");
	b.onToolCall("bash");
	assert.ok(b.summary.includes("2"));
});
