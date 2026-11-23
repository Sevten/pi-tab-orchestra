/**
 * 纪律卡两优化（2026-11-23 拍板「两个都做」）单测：
 * ①计数分档——只读命令串与写操作串分开计数；只读软阈放宽到 6、写维持 3；
 *   violation-state 记分档计数，文案如实标注档位。
 * ②呈现挂尾——disciplineRecallTiered 纯函数 + 挂尾文案形态（旧独立起卡退役）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
	classifyCommand,
	classifyToolCall,
	OriginBudget,
	DEFAULT_ORIGIN_BUDGET,
	type OriginBudgetConfig,
} from "../domain/origin-budget.ts";
import {
	endTurnViolationState,
	emptyViolationState,
	parseViolationState,
	disciplineRecallTiered,
	violationRecallText,
	violationWakeHint,
} from "../domain/violation-state.ts";

/* ---------------- ① 计数分档：classifyCommand ---------------- */

describe("计数分档：classifyCommand（纯函数）", () => {
	test("只读命令串 → read", () => {
		for (const c of ["cat foo.txt", "ls -la", "grep -rn x .", "head -5 f", "tail f", "git log", "git status", "git diff", "git show HEAD"]) {
			assert.equal(classifyCommand(c), "read", c);
		}
	});
	test("写操作串 → write", () => {
		for (const c of ["mv a b", "rm -rf x", "git commit -m x", "git push", "npm test", "echo hi > f", "sed -i s/a/b/ f", "curl http://x"]) {
			assert.equal(classifyCommand(c), "write", c);
		}
	});
	test("混合串：任一段写档 → 整串写档（cat x && rm y）", () => {
		assert.equal(classifyCommand("cat foo && rm bar"), "write");
		assert.equal(classifyCommand("git status; npm install"), "write");
	});
	test("git 写子命令按写（commit/push/config set）", () => {
		assert.equal(classifyCommand("git add ."), "write");
		assert.equal(classifyCommand("git config user.name x"), "write");
	});
	test("非命令串（undefined/空）保守按写", () => {
		assert.equal(classifyCommand(undefined), "write");
		assert.equal(classifyCommand(""), "write");
	});
	test("classifyToolCall：pi 只读工具按工具名判", () => {
		assert.equal(classifyToolCall("read"), "read");
		assert.equal(classifyToolCall("grep"), "read");
		assert.equal(classifyToolCall("edit"), "write");
		assert.equal(classifyToolCall("bash", { command: "ls" }), "read");
	});
});

/* ---------------- ① 计数分档：OriginBudget 分档计数 ---------------- */

describe("计数分档：OriginBudget 分档计数", () => {
	const cfg: OriginBudgetConfig = { ...DEFAULT_ORIGIN_BUDGET, softThreshold: 3, readSoftThreshold: 6, exemptTools: [] };
	test("只读串与写串分开计数（count = 之和）", () => {
		const b = new OriginBudget(cfg);
		b.onToolCall("bash", { input: { command: "cat a" } });
		b.onToolCall("bash", { input: { command: "ls" } });
		b.onToolCall("bash", { input: { command: "rm b" } });
		assert.equal(b.readCount, 2);
		assert.equal(b.writeCount, 1);
		assert.equal(b.count, 3);
	});
	test("endTurn 快照带分档字段", () => {
		const b = new OriginBudget(cfg);
		b.onToolCall("bash", { input: { command: "git log" } });
		b.onToolCall("bash", { input: { command: "git commit -m x" } });
		const snap = b.endTurn();
		assert.equal(snap.violations, 2);
		assert.equal(snap.readViolations, 1);
		assert.equal(snap.writeViolations, 1);
	});
	test("onInput 清零同时清分档", () => {
		const b = new OriginBudget(cfg);
		b.onToolCall("bash", { input: { command: "ls" } });
		b.onInput();
		assert.equal(b.readCount, 0);
		assert.equal(b.writeCount, 0);
		assert.equal(b.count, 0);
	});
	test("缺省 readSoftThreshold=6（拍板完整落地）：DEFAULT_ORIGIN_BUDGET 自带分档", () => {
		assert.equal(DEFAULT_ORIGIN_BUDGET.readSoftThreshold, 6);
	});
	test("未分档配置（显式 readSoftThreshold 去除）endTurn 不带分档字段（向后兼容）", () => {
		const b = new OriginBudget({ ...DEFAULT_ORIGIN_BUDGET, exemptTools: [], readSoftThreshold: undefined });
		b.onToolCall("bash", { input: { command: "ls" } });
		const snap = b.endTurn();
		assert.equal(snap.readViolations, undefined);
		assert.equal(snap.writeViolations, undefined);
	});
});

/* ---------------- ① 计数分档：violation-state 分档持久化 ---------------- */

describe("计数分档：violation-state 分档持久化", () => {
	test("endTurnViolationState 写入分档计数", () => {
		const st = endTurnViolationState(emptyViolationState(), { violations: 7, threshold: 3, userInput: false, readViolations: 6, writeViolations: 1 }, "t1");
		assert.equal(st.lastTurnReadViolations, 6);
		assert.equal(st.lastTurnWriteViolations, 1);
		assert.equal(st.lastTurnViolations, 7);
	});
	test("零违规回合分档字段归零落盘（门回春口径一致）", () => {
		const st = endTurnViolationState(emptyViolationState(), { violations: 0, threshold: 3, userInput: true, readViolations: 0, writeViolations: 0 }, "t2");
		assert.equal(st.lastTurnViolations, 0);
		assert.equal(st.lastTurnReadViolations, 0);
		assert.equal(st.lastTurnWriteViolations, 0);
	});
	test("parse 旧格式（无分档字段）→ 字段缺省（向后兼容）", () => {
		const st = parseViolationState({ lastTurnViolations: 4, lastTurnSoftThreshold: 3, streak: 1 });
		assert.equal(st.lastTurnReadViolations, undefined);
		assert.equal(st.lastTurnWriteViolations, undefined);
	});
	test("parse 分档字段非负整数校验，非法即缺省", () => {
		const st = parseViolationState({ lastTurnViolations: 4, lastTurnSoftThreshold: 3, lastTurnReadViolations: -1, lastTurnWriteViolations: "x" });
		assert.equal(st.lastTurnReadViolations, undefined);
		assert.equal(st.lastTurnWriteViolations, undefined);
	});
});

/* ---------------- ① 文案如实标注档位 ---------------- */

describe("文案档位标注", () => {
	test("violationWakeHint 只读档标注", () => {
		assert.ok(violationWakeHint(6, "read").includes("6"));
		assert.ok(violationWakeHint(6, "read").includes("只读档"));
		assert.ok(violationWakeHint(3, "write").includes("写操作档"));
		assert.ok(!violationWakeHint(5).includes("档"), "无档位信息不加标注");
	});
	test("violationRecallText 带分档构成（只读 6 + 写 1）", () => {
		const st = endTurnViolationState(emptyViolationState(), { violations: 7, threshold: 3, userInput: false, readViolations: 6, writeViolations: 1 }, "t1");
		const text = violationRecallText(st);
		assert.ok(text, "升级档必注入");
		assert.ok(text!.includes("只读 6 + 写 1"));
	});
});

/* ---------------- ② 呈现挂尾：disciplineRecallTiered ---------------- */

describe("呈现挂尾：disciplineRecallTiered（纯函数）", () => {
	test("达软阈返回回顾文案，带分档构成", () => {
		const st = parseViolationState({ lastTurnViolations: 5, lastTurnSoftThreshold: 3, lastTurnReadViolations: 4, lastTurnWriteViolations: 1 });
		const text = disciplineRecallTiered(st);
		assert.ok(text);
		assert.ok(text!.includes("5 次操作"));
		assert.ok(text!.includes("只读 4 + 写 1"));
		assert.ok(text!.includes("tab_spawn"), "动作指引保留（模型侧自查依据）");
	});
	test("未分档旧记录不加构成括号", () => {
		const text = disciplineRecallTiered(parseViolationState({ lastTurnViolations: 5, lastTurnSoftThreshold: 3 }));
		assert.ok(text);
		assert.ok(text!.includes("5 次操作"));
		assert.ok(!text!.includes("只读"));
	});
	test("零违规返回 null（不敲打）", () => {
		assert.equal(disciplineRecallTiered(emptyViolationState()), null);
	});
});
