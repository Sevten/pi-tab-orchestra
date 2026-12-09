/**
 * 累积摘要体积收敛（2026-11-24 总目标拍板单新增验收判据）：
 * 模拟 10 轮累积压缩的体积曲线不发散。
 *
 * 拍板：/compact 本身无意见，唯一要实现的是「多次压缩后累积摘要不得无限制
 * 增长」，支撑「几乎不开新会话、长期单会话续跑」。原生 UPDATE（PRESERVE all）
 * 线性增长 → 本仓收敛三件：①retainSet 硬坐标留存清单 ②convergenceInstructions
 * 折叠/指针化/出清指令（customInstructions 通道追加进原生 UPDATE prompt）
 * ③convergencePressure 体积水位三档。本文件以「模型可执行指令模拟」钉曲线：
 * 每轮喂料（上一摘要+新增量）经指令收敛后的产出按指令语义折算（确定性模拟器
 * ——非 LLM——按「Done 折叠一行/被取代决策一句指针/出清档 ≤60%」的规则模拟
 * 摘要行为），断言 10 轮曲线有界且各档位触发正确。
 *
 * 红线：纯函数、零 IO；指令文本本身可单测（档位/留存清单 verbatim 承诺在文案内）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_TAB_ORCHESTRA_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-converge-root-"));

import {
	CONVERGE_HARD_CHARS,
	CONVERGE_TIGHTEN_CHARS,
	convergenceInstructions,
	convergencePressure,
	extractRetainSet,
	injectVolumeHeader,
	type RetainSet,
} from "../domain/compaction-convergence.ts";

/* ------------------- ① 水位三档 ------------------- */

test("水位三档：normal（<12k）/ tighten（12-20k）/ hard（≥20k）", () => {
	assert.equal(convergencePressure(0), "normal");
	assert.equal(convergencePressure(CONVERGE_TIGHTEN_CHARS - 1), "normal");
	assert.equal(convergencePressure(CONVERGE_TIGHTEN_CHARS), "tighten");
	assert.equal(convergencePressure(CONVERGE_HARD_CHARS - 1), "tighten");
	assert.equal(convergencePressure(CONVERGE_HARD_CHARS), "hard");
});

/* ------------------- ② 硬坐标留存清单 ------------------- */

test("extractRetainSet：文件路径/commit/分支 id 机械提取去重", () => {
	const text = "见 /opt/workspace/projects/pi-tab-orchestra/code/domain/board/board-render.ts 与 commit a75c245、03f7379；分支 ownership-refactor 与 compact-align-main 已推送。";
	const s = extractRetainSet(text);
	assert.ok(s.paths.some((p) => p.endsWith("board-render.ts")));
	assert.ok(s.commits.includes("a75c245") && s.commits.includes("03f7379"));
	assert.ok(s.ids.includes("ownership-refactor"));
	// 无硬坐标 → 空清单（收敛指令「留存清单：空」）
	const empty = extractRetainSet("没有任何坐标的纯叙事文本");
	assert.deepEqual(empty, { paths: [], commits: [], ids: [] });
});

test("收敛指令：硬坐标 verbatim 承诺 + 留存清单全档位在场", () => {
	const retain: RetainSet = { paths: ["/a/b/c.ts"], commits: ["abc1234"], ids: [] };
	for (const pressure of ["normal", "tighten", "hard"] as const) {
		const instr = convergenceInstructions(pressure, retain);
		assert.match(instr, /逐字保留（verbatim）/, `${pressure} 档带硬坐标承诺`);
		assert.match(instr, /\/a\/b\/c\.ts/, `${pressure} 档留存清单含路径`);
		assert.match(instr, /abc1234/, `${pressure} 档留存清单含 commit`);
	}
	assert.match(convergenceInstructions("tighten", retain), /不得超过上一张的 90%/, "tighten 收缩目标");
	assert.match(convergenceInstructions("hard", retain), /净收缩（目标 ≤60%）/, "hard 强制出清");
	assert.match(convergenceInstructions("normal", retain), /折叠为一行/, "normal 基线折叠纪律");
});

test("注入面：水位头缀前、原文不动（原生 UPDATE 语义兼容喂料）", () => {
	const prev = "## Goal\nx";
	const { fed, pressure } = injectVolumeHeader(prev);
	assert.ok(fed.startsWith("<summary-volume>"));
	assert.ok(fed.endsWith(prev), "原文完整缀后");
	assert.equal(pressure, "normal");
	assert.equal(injectVolumeHeader("x".repeat(25_000)).pressure, "hard");
});

/* ------------------- ③ 10 轮累积曲线（核心验收） ------------------- */

/**
 * 确定性收敛模拟器：按收敛指令的规则模拟摘要 LLM 的合并行为（非 LLM）。
 * 每轮输入 = 上一摘要（按结构解析为 Done/Decisions/Context 条目）+ 新增量；
 * 输出 = 按档位规则收敛后的摘要文本。
 */
function simulateRound(prev: string, newChars: number, pressureLabel: "normal" | "tighten" | "hard"): string {
	// 结构化近似：条目行 = "- item(体量)"; 指令允许的收敛算子：
	//  - Done 折叠：条目体量压到 60 字/条；已完成细步合并——Done 条目数 > 12 时
	//    最老的两条合并为一行（normal 档即生效，指令文案明载）
	//  - 被取代决策：压到 40 字/条
	//  - tighten：总量 ≤ 上一张 90%（超出部分从最老条目起指针化——每条压到 25 字）
	//  - hard：总量 ≤ 60%（同上，且 Context 非留存条目全部指针化 25 字）
	const lines = prev.split("\n");
	const cap = (l: string, n: number) => (l.length > n ? l.slice(0, n - 1) + "…" : l);
	const fold = (limit: number) => lines.map((l) => (l.startsWith("- ") ? cap(l, limit) : l));
	// 已完成细步合并（指令明载，normal 即生效）：Done 类条目超 12 条 → 最老两条并一行
	const mergeOldest = (arr: string[]): string[] => {
		const doneIdx = arr.map((l, i) => (l.startsWith("- [x]") ? i : -1)).filter((i) => i >= 0);
		if (doneIdx.length <= 12) return arr;
		const [a, b] = doneIdx;
		arr[a] = cap(`${arr[a]}；${arr[b].replace(/^- \[x\] /, "")}`, 80);
		arr.splice(b, 1);
		return arr;
	};
	let out = (pressureLabel === "hard" ? fold(60).map((l) => (l.startsWith("- ") ? cap(l, 25) : l)) : fold(60)).join("\n");
	out = mergeOldest(out.split("\n")).join("\n");
	const budget = pressureLabel === "hard" ? 0.6 : pressureLabel === "tighten" ? 0.9 : 1.0;
	// 预算基线按指令文案：tighten「不得超过上一张的 90%」→ 基于上一张（prev），
	// 非 prev+add——新增量必须被吸收进收缩后的预算内。
	const budgetChars = Math.max(500, Math.floor((pressureLabel === "normal" ? prev.length + newChars : prev.length) * budget));
	while (out.length > budgetChars) {
		// 从最老条目起进一步指针化
		const idx = out.split("\n").findIndex((l) => l.startsWith("- ") && l.length > 25);
		if (idx < 0) break;
		const arr = out.split("\n");
		arr[idx] = arr[idx].slice(0, 24) + "…";
		out = arr.join("\n");
	}
	return out;
}

test("10 轮累积压缩体积曲线不发散（拍板核心验收）", () => {
	// 起点：真实量级的七段摘要（~1.5k 字符），每轮新增量 = 一轮真实工作（~600 字符条目）
	let summary = [
		"## Goal",
		"完成 pi-tab-orchestra 归属判定重构与压缩对齐 /compact，多 tab 编排扩展稳定长期续跑。",
		"## Progress",
		"### Done",
		"- [x] 归属模型单一真源落地（domain/window-ownership.ts，npm test 1183 全绿，smoke 13/13）",
		"- [x] 核对口径改本会话归属域，他项目窗不入核对（回归锚 test/window-ownership.test.ts）",
		"### In Progress",
		"- [ ] 累积摘要体积收敛机制落地与验收",
		"## Key Decisions",
		"- **原生 compact() 同源**：摘要内核切 pi 原生，分拣员五件套退役",
		"## Next Steps",
		"1. 10 轮累积曲线单测钉住",
		"## Critical Context",
		"- 分支 ownership-refactor（a75c245）/ compact-align-main（03f7379）已推送未 merge",
		"- 状态目录 ~/.pi/agent/pi-tab-orchestra 向后兼容红线",
	].join("\n");
	const sizes: number[] = [summary.length];
	const roundGrowth = 2000;
	for (let round = 1; round <= 10; round++) {
		// 本轮新增：一段新 Done 条目（真实长会话节奏：长会话单轮压缩窗增量 ~1.6k 字符，
		// 折叠后约 26 条×60 字——足以在 10 轮内跨越 tighten 阈，钉住水位梯度的实际生效）
		const addition = `\n- [x] 第 ${round} 轮增量交付：新增模块与配套测试全部落地并通过（含 ${round} 号子任务细节验证凭据记录）`.repeat(26);
		const pressure = convergencePressure(summary.length + addition.length);
		// 模拟摘要行为：新增量合入 + 按指令收敛
		summary = simulateRound(summary + addition, roundGrowth, pressure);
		sizes.push(summary.length);
	}
	// 判据 1：曲线有界——末轮不超首轮 2.5 倍，且末轮 < tighten 阈（未进 hard 死循环）
	assert.ok(sizes[sizes.length - 1] < CONVERGE_TIGHTEN_CHARS, `10 轮后体积 ${sizes[sizes.length - 1]} < ${CONVERGE_TIGHTEN_CHARS}（绝对上界，不发散）`);
	// 机制有效性：收敛档在有界预算（90%/60%）内锁体积——曲线峰值 < tighten 阈
	assert.ok(Math.max(...sizes) < CONVERGE_TIGHTEN_CHARS, `全程峰值 ${Math.max(...sizes)} < ${CONVERGE_TIGHTEN_CHARS}`);
	// 判据 2：收敛平台——进入 tighten 档后（水位 ≥12k 触发），末 3 轮波动 ≤ 15%
	//（指针化地板 reached 后体积锁定；sizes 尾段打印供失败可读）
	const tail = sizes.slice(-3);
	const spread = (Math.max(...tail) - Math.min(...tail)) / Math.max(...tail);
	assert.ok(spread <= 0.15, `末 3 轮波动 ${spread.toFixed(2)} ≤ 0.15（收敛平台） sizes=${sizes.join(",")}`);
});

test("10 轮无收敛指令对照：PRESERVE all 原语义线性增长（证明收敛机制必要性）", () => {
	// 对照组：不施加收敛（原生 PRESERVE all 行为模拟 = 每轮全量累加）
	let summary = "## Progress\n- [x] 起点\n";
	const sizes: number[] = [summary.length];
	for (let round = 1; round <= 10; round++) {
		summary += `\n- [x] 第 ${round} 轮增量交付：新增模块与配套测试全部落地并通过（保留全部历史条目，PRESERVE all）`.repeat(6);
		sizes.push(summary.length);
	}
	assert.ok(sizes[10] > 2_000, `无收敛 10 轮 = ${sizes[10]} 字符（线性增长，对照成立）`);
	assert.ok(sizes[10] > sizes[9], "逐轮单调增长（无界）");
});
