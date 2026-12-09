/**
 * 回归锁（退化模式矩阵单，2026-12-02）：用 2026-12-02 两起真实案例做 fixture，
 * 加合法重复反例防误报。
 *
 * 真实案例（矩阵头注背景）：
 *  - atn-retire 分析瘫痪：1.4h 零产出 grep 循环（同命令重复、输出不变）→ A6 应告警；
 *  - role-rename 自增计数器：`echo X78` / `echo X79` / `echo X80`（同命令+同输出+
 *    0.0s，计数器自增是唯一变量）→ 归一化后同串，A6 应告警。
 *
 * 反例（矩阵 A8 / §七#2）：合法轮询（输出在变）、合法重试（stateSig 变化）、
 * 批量验证（同命令但输出不同/有 commit）、重复次数不足、空输出——全部不得误报。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	detectToolLoop,
	detectOutputRepetition,
	normalizeCommand,
	outputFingerprint,
	type ToolCallObservation,
} from "../domain/tool-loop-core.ts";
// detectDegradationMarkers imported below with the B-class section
import { evaluateSignals, resolveThresholds, type SnapshotView } from "../domain/watchdog-core.ts";
import { SnapshotState } from "../domain/snapshot.ts";

const NOW = Date.parse("2026-12-02T03:00:00Z");
const min = (n: number): string => new Date(NOW - n * 60000).toISOString();

/** 合成环：同一命令重复 N 次，可选输出/stateSig。 */
function ring(n: number, opts: { summary?: string; output?: string; stateSig?: string; outputHash?: string; perCall?: (i: number, o: ToolCallObservation) => ToolCallObservation } = {}): ToolCallObservation[] {
	return Array.from({ length: n }, (_, i) => {
		const base: ToolCallObservation = {
			tool: "bash",
			summary: opts.summary ?? "rg -n pattern src",
			output: opts.output ?? "match line 1\nmatch line 2",
			...(opts.stateSig ? { stateSig: opts.stateSig } : {}),
			...(opts.outputHash ? { outputHash: opts.outputHash } : {}),
		};
		return opts.perCall ? opts.perCall(i, base) : base;
	});
}

test("回归锁·role-rename 计数器：echo X78/X79/X80 归一化后同串 → A6 告警", () => {
	// 真实形态：自增计数器是唯一变量；输出完全相同（0.0s + 计数行）；零 commit 零 diff
	const calls: ToolCallObservation[] = [78, 79, 80, 81, 82].map((n) => ({
		tool: "bash",
		summary: `bash: echo X${n}`,
		outputHash: "same-hash",
		stateSig: "abc1234|0",
	}));
	assert.equal(normalizeCommand("bash: echo X78"), normalizeCommand("bash: echo X82"), "归一化剥离计数器");
	const r = detectToolLoop(calls);
	assert.equal(r.loop, true, "计数器死循环必须命中");
	assert.equal(r.repeatCount, 5);
	assert.match(r.command, /echo X\*/);
	assert.equal(r.fingerprint, "same-hash");
});

test("回归锁·atn-retire 分析瘫痪：grep 循环 1.4h 零产出 → A6 告警", () => {
	const r = detectToolLoop(ring(7, { summary: "bash: grep -rn 'finalize' src/", stateSig: "e20a77a|0" }));
	assert.equal(r.loop, true);
	assert.equal(r.repeatCount, 7);
	assert.equal(r.fingerprint, outputFingerprint({ tool: "bash", summary: "", output: "match line 1\nmatch line 2" }), "同输出 → 同指纹");
});

/* ---------------------------- 反例（不得误报） ---------------------------- */

test("反例·合法轮询：输出在变（等文件出现）→ 不告警", () => {
	let i = 0;
	const calls = ring(8, {
		summary: "bash: ls /tmp/wait-for.txt",
		stateSig: "e20a77a|0",
		perCall: (_i, o) => ({ ...o, output: `total 0\nattempt ${++i}` }), // 输出每次不同
	});
	assert.equal(detectToolLoop(calls).loop, false, "输出变化 = 轮询有进展，②不成立");
});

test("反例·合法重试/推进：stateSig 变化（有 commit / diff 变化）→ 不告警", () => {
	const calls = ring(8, {
		summary: "bash: npm test",
		outputHash: "same-hash",
		perCall: (i, o) => ({ ...o, stateSig: i < 4 ? "e20a77a|3" : "f00dbab|5" }), // 期间有 commit
	});
	assert.equal(detectToolLoop(calls).loop, false, "③零状态变化不成立");
});

test("反例·批量验证：重复 4 次（< 5 阈）→ 不告警", () => {
	const calls = ring(4, { stateSig: "e20a77a|0" });
	assert.equal(detectToolLoop(calls).loop, false, "①重复次数不足");
});

test("反例·空输出不可比 → 不告警（保守不虚报）", () => {
	const calls = ring(6, { output: "", stateSig: "e20a77a|0" });
	assert.equal(detectToolLoop(calls).loop, false, "②输出非空才可比");
});

test("反例·无状态取证（stateSig 全空）→ 不告警（③不可证保守不报）", () => {
	const calls = ring(6);
	assert.equal(detectToolLoop(calls).loop, false, "无 stateSig = 判据③不可证");
});

test("反例·输出中途变化重置计数：3 次旧输出 + 4 次新输出 → 不告警", () => {
	const calls = ring(7, {
		summary: "bash: grep x .",
		stateSig: "e20a77a|0",
		perCall: (i, o) => ({ ...o, outputHash: i < 3 ? "hash-a" : "hash-b" }),
	});
	assert.equal(detectToolLoop(calls).loop, false, "同串不同输出段各 < 5");
});

/* ---------------------------- 快照信号端到端 ---------------------------- */

function snapView(loopRing: unknown[], extra: Record<string, unknown> = {}): SnapshotView {
	return {
		sessionId: "tab-1",
		label: "tab-1",
		project: "demo",
		dispatched: true,
		phase: "streaming",
		lastEventAt: min(1),
		loopRing,
		...extra,
	} as never;
}

/** 观测 → 快照环条目形态（output → outputHash，与真实采集面一致）。 */
function toRing(calls: ToolCallObservation[]): unknown[] {
	return calls.map((o) => ({
		tool: o.tool,
		normalized: o.summary,
		outputHash: outputFingerprint(o),
		...(o.stateSig ? { stateSig: o.stateSig } : {}),
	}));
}

test("端到端·evaluateSignals：死循环环 → tool-loop 信号；健康环 → 无信号", () => {
	const th = resolveThresholds({});
	const bad = evaluateSignals([], [snapView(toRing(ring(5, { stateSig: "abc1234|0" })))], th, NOW);
	assert.equal(bad.filter((s) => s.kind === "tool-loop").length, 1, "A6 经快照信号面成立");
	assert.match(bad[0].detail, /重复 5 次/);
	assert.match(bad[0].detail, /tab_steer \/ tab_abort/, "告警带处置建议，不自动中断");

	const healthy = evaluateSignals([], [snapView(toRing(ring(3, { stateSig: "abc1234|0" })))], th, NOW);
	assert.equal(healthy.filter((s) => s.kind === "tool-loop").length, 0, "重复不足 = 零信号");
});

/* ---------------------------- A7 output-repetition ---------------------------- */

const DEGENERATE_TAIL = "分析瘫痪分析瘫痪".repeat(60); // 同段循环收尾

test("A7·退化输出（后缀 50-gram 重复 ≥10）→ output-repetition", () => {
	const r = detectOutputRepetition(DEGENERATE_TAIL);
	assert.equal(r.repetitive, true);
	assert.ok(r.repeatCount >= 10);
	assert.ok(r.length > 200);
});

test("A7 反例·正常长文本 → 不告警；短文本 → 不评", () => {
	const normal = "这是一段正常而有信息量的分析文字，第" + "一二三四五六七八九十".repeat(3) + "条结论各有不同。".repeat(12) + "综上所述，方案取舍与测试结果互相印证，逻辑链条完整闭合。".repeat(9); // 长且非循环
	const rn = detectOutputRepetition(normal);
	assert.equal(rn.repetitive, false, `正常长文本后缀重复仅 ${rn.repeatCount} 次，远低于阈`);
	assert.equal(detectOutputRepetition("short output").repetitive, false, "长度 ≤200 不评");
});

test("A7 端到端·evaluateSignals：快照 outputTail 退化 → output-repetition 信号带 tab_remodel 建议", () => {
	const th = resolveThresholds({});
	const sigs = evaluateSignals([], [snapView([], { outputTail: DEGENERATE_TAIL })], th, NOW);
	const rep = sigs.filter((s) => s.kind === "output-repetition");
	assert.equal(rep.length, 1);
	assert.match(rep[0].detail, /tab_remodel/);
});

/* ---------------------------- 阈值 env 可配 ---------------------------- */

test("阈值 env 可配：PI_PPS_WD_TOOL_LOOP_MIN / PI_PPS_WD_OUTPUT_REP_MIN", () => {
	const th = resolveThresholds({ PI_PPS_WD_TOOL_LOOP_MIN: "3", PI_PPS_WD_OUTPUT_REP_MIN: "4" });
	assert.equal(th.toolLoopRepeatMin, 3);
	assert.equal(th.outputRepetitionMin, 4);
	// 阈 3 时重复 3 次即告警
	const calls = ring(3, { stateSig: "abc1234|0" });
	assert.equal(detectToolLoop(calls, { repeatMin: th.toolLoopRepeatMin }).loop, true);
});

/* ---------------------------- 采集面（SnapshotState 环） ---------------------------- */

test("采集面·SnapshotState：环推进/回合清空/outputTail 覆盖写", () => {
	const st = new SnapshotState({ sessionId: "tab-1", label: "tab-1", project: "demo", dispatched: true, now: () => min(0) });
	for (let i = 0; i < 7; i++) st.pushLoopObservation("bash", `bash: echo X${i}`, "out");
	st.fillLoopObservationOutput("final out");
	st.onTurnStart(); // 新回合 → 环清空
	const render = st.render();
	assert.equal(render.loopRing?.length ?? 0, 0, "回合切换清空采集环");
	st.pushLoopObservation("bash", "bash: grep x .", "");
	st.fillLoopObservationOutput("loop out");
	const render2 = st.render();
	assert.equal(render2.loopRing?.length, 1);
	assert.equal(render2.loopRing?.[0]?.outputHash, outputFingerprint({ tool: "bash", summary: "", output: "loop out" }), "end 侧回填输出指纹");
	assert.equal(render2.loopRing?.[0]?.normalized, "bash: grep x .", "写入时已归一（摘要本身含 bash: 前缀属正常形态，原样保留）");
	st.onAssistantText(DEGENERATE_TAIL);
	assert.ok((st.render().outputTail ?? "").length <= 400, "outputTail 截尾");
});

/* ---------------------------- 看板暴露（矩阵 §六第 1 步） ---------------------------- */

import { latestOutputOf, loopRepeatTag } from "../domain/board/board-render.ts";
import type { LiveStat } from "../domain/board/board-render.ts";

function liveWith(ring: { tool: string; normalized: string; outputHash: string }[], extra: Partial<LiveStat> = {}): LiveStat {
	return { phase: "running", loopRing: ring, ...extra } as never;
}

test("看板暴露·loopRepeatTag：重复环标「重复×N，输出不变」；健康环不标", () => {
	const rep = liveWith([1, 2, 3, 4, 5].map((i) => ({ tool: "bash", normalized: "grep x .", outputHash: "h1" })));
	assert.equal(loopRepeatTag(rep), "（重复×5，输出不变）");
	const healthy = liveWith([
		{ tool: "bash", normalized: "npm test", outputHash: "a" },
		{ tool: "bash", normalized: "npm test", outputHash: "b" }, // 输出变了：重置
	]);
	assert.equal(loopRepeatTag(healthy), "", "输出变化不标");
	const single = liveWith([{ tool: "bash", normalized: "ls", outputHash: "h" }]);
	assert.equal(loopRepeatTag(single), "", "单次不标");
});

test("看板暴露·latestOutputOf：①层工具明细 + 重复计数并列", () => {
	const live = liveWith([1, 2, 3, 4, 5, 6].map(() => ({ tool: "bash", normalized: "bash: grep x .", outputHash: "h1" })), {
		currentTool: { tool: "bash", summary: "bash: grep x .", startedAt: min(0) },
	});
	const out = latestOutputOf(live, NOW + 30000);
	assert.match(out, /bash: grep x \./);
	assert.match(out, /重复×6，输出不变/, "①层（currentTool 在跑）也带重复计数");
	// ②层（无 currentTool、回合内 lastTools）同样带
	const live2 = liveWith([1, 2, 3].map(() => ({ tool: "bash", normalized: "bash: grep x .", outputHash: "h1" })), {
		lastTools: [{ tool: "bash", summary: "bash: grep x .", at: min(1), ok: true }],
	});
	assert.match(latestOutputOf(live2, NOW), /重复×3，输出不变/);
	// ④层（deliver 摘要）不带（环只描述工具调用）
	const live3 = { phase: "running" } as never as LiveStat;
	assert.ok(!latestOutputOf(live3, NOW, { summary: "结论", at: min(1) }).includes("重复"));
});

/* ---------------------------- B 类看板标记（信息层，永不告警） ---------------------------- */

import { bMarkerTags } from "../domain/board/board-render.ts";
import { detectDegradationMarkers } from "../domain/tool-loop-core.ts";

test("B 类·detectDegradationMarkers：B1/B2/B3 判据与保守不标", () => {
	// 纯函数直接测（矩阵判据原义）
	// B1：同文件改 ≥3 ∧ 测试结果不变 ∧ 无 commit ∧ 窗 ≥20min
	assert.equal(detectDegradationMarkers({
		fileTouchCounts: { "a.ts": 3, "b.ts": 1 }, testResultChanged: false, hasNewCommit: false, windowMin: 25,
		claimedDone: false, hasVerificationEvidence: false, hasCommit: false, turnAgeMin: 25, noFileChanges: false,
	}).spinningInPlace, true);
	// B1 反例：测试结果有变 → 不标
	assert.equal(detectDegradationMarkers({
		fileTouchCounts: { "a.ts": 3 }, testResultChanged: true, hasNewCommit: false, windowMin: 25,
		claimedDone: false, hasVerificationEvidence: false, hasCommit: false, turnAgeMin: 25, noFileChanges: false,
	}).spinningInPlace, false);
	// B1 反例：测试结果不可得（undefined）→ 保守不标
	assert.equal(detectDegradationMarkers({
		fileTouchCounts: { "a.ts": 3 }, hasNewCommit: false, windowMin: 25,
		claimedDone: false, hasVerificationEvidence: false, hasCommit: false, turnAgeMin: 25, noFileChanges: false,
	}).spinningInPlace, false);
	// B2：声称完成 ∧ 无 commit ∧ 无验证证据
	const d = detectDegradationMarkers({
		fileTouchCounts: {}, hasNewCommit: false, windowMin: 5,
		claimedDone: true, hasVerificationEvidence: false, hasCommit: false, turnAgeMin: 5, noFileChanges: false,
	});
	assert.equal(d.prematureClosure, true);
	// B2 反例：有验证证据 → 不标
	assert.equal(detectDegradationMarkers({
		fileTouchCounts: {}, hasNewCommit: false, windowMin: 5,
		claimedDone: true, hasVerificationEvidence: true, hasCommit: false, turnAgeMin: 5, noFileChanges: false,
	}).prematureClosure, false);
	// B3：≥30min 零 commit 零文件改动
	assert.equal(detectDegradationMarkers({
		fileTouchCounts: {}, hasNewCommit: false, windowMin: 35,
		claimedDone: false, hasVerificationEvidence: false, hasCommit: false, turnAgeMin: 35, noFileChanges: true,
	}).zeroOutput, true);
	// B3 反例：有文件改动 → 不标
	assert.equal(detectDegradationMarkers({
		fileTouchCounts: {}, hasNewCommit: false, windowMin: 35,
		claimedDone: false, hasVerificationEvidence: false, hasCommit: false, turnAgeMin: 35, noFileChanges: false,
	}).zeroOutput, false);
});

test("B 类·看板状态列缀标：疑似原地打转 / 完成声明无证据 / 零产出（信息层，无告警路径）", () => {
	const base = { phase: "running", segmentStartAt: new Date(NOW - 25 * 60000).toISOString() };
	const b1 = bMarkerTags({ ...base, bMarkers: { fileTouchCounts: { "a.ts": 3 }, sawVerification: false, doneClaimed: false } } as never, NOW);
	assert.match(b1, /疑似原地打转/);
	const b2 = bMarkerTags({ ...base, bMarkers: { fileTouchCounts: {}, sawVerification: false, doneClaimed: true } } as never, NOW);
	assert.match(b2, /完成声明无证据/);
	const b3 = bMarkerTags({ phase: "running", segmentStartAt: new Date(NOW - 35 * 60000).toISOString(), bMarkers: { fileTouchCounts: {}, sawVerification: false, doneClaimed: false } } as never, NOW);
	assert.match(b3, /零产出/);
	// 反例：窗口不足 / 空闲态不标
	const young = bMarkerTags({ ...base, segmentStartAt: new Date(NOW - 5 * 60000).toISOString(), bMarkers: { fileTouchCounts: { "a.ts": 3 }, sawVerification: false, doneClaimed: false } } as never, NOW);
	assert.equal(young, "");
	const idle = bMarkerTags({ phase: "idle", segmentStartAt: new Date(NOW - 35 * 60000).toISOString(), bMarkers: { fileTouchCounts: {}, sawVerification: false, doneClaimed: false } } as never, NOW);
	assert.equal(idle, "", "空闲冻结态不伪装成进行中，B1/B3 不标（B2 完成声明与相位无关，另断言）");
	// 无 bMarkers（旧快照）→ 不标
	assert.equal(bMarkerTags({ phase: "running" } as never, NOW), "");
});
