/**
 * 唤醒域严格化（2026-11-23 用户重申拍板语义）回归单测：
 * PM 域下指纹输入 = filterWakeRowsByScope 行集 + 仅本域异常信号 + 本域 ⚑；
 * 他项目任何变化（含 ⚑ 1↔2 摆动、管家行变化、异常信号）不得翻转唤醒指纹。
 * steward/none/global 维持全量指纹不变。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
	filterWakeRowsByScope,
	filterAnomalyLabelsByScope,
	wakeRowKey,
	type BoardScope,
} from "../domain/board-scope.ts";

const pmScope: BoardScope = { kind: "pm", project: "/proj/home" };
const labelMap = new Map<string, string>([
	["home-w1", "/proj/home"],
	["other-w2", "/proj/other"],
	["other-pm", "/proj/other"],
	["home-pm", "/proj/home"],
]);

const row = (over: Partial<{ tab: string; phase: string; deliverCount: number; originSessionId: string; sessionId: string; unacked: [string, { kind: string; settledAt: string }][] }>) => ({
	tab: "",
	phase: "running",
	deliverCount: 0,
	...over,
});

describe("唤醒域严格化：filterWakeRowsByScope（PM 域行集）", () => {
	test("他项目工人行/管家行不进 PM 域指纹行集；本域行与本席派出行进", () => {
		const rows = [
			row({ tab: "other-w2", originSessionId: "other-origin" }),
			row({ tab: "other-pm", originSessionId: "other-origin" }),
			row({ tab: "home-w1", originSessionId: "home-origin" }),
			row({ tab: "x", originSessionId: "ME", sessionId: "s-x" }),
		];
		const kept = filterWakeRowsByScope(rows as never[], { scope: pmScope, ownSessionId: "ME", projectByLabel: labelMap });
		const tabs = kept.map((t) => (t as { tab: string }).tab).sort();
		assert.deepEqual(tabs, ["home-w1", "x"], `他项目两行（含管家行）必须被剔除：${tabs}`);
	});
});

describe("唤醒域严格化：⚑ 摆动不翻转指纹（wakeRowKey）", () => {
	test("他项目 ⚑ +1/-1 摆动 → PM 域指纹不变（提问贡献剔除）", () => {
		// 他项目行被 filterWakeRowsByScope 剔除后根本不进指纹——这里验证域内行口径：
		// 本域行 deliverCount 相同但提问数不同 → 键相同。
		const withQ = { tab: "home-w1", phase: "running", deliverCount: 3, unacked: new Map([["d1", { kind: "提问" }]]) };
		const withoutQ = { tab: "home-w1", phase: "running", deliverCount: 3, unacked: new Map() };
		assert.equal(wakeRowKey(withQ, pmScope), wakeRowKey(withoutQ, pmScope), "PM 域提问不进指纹");
	});
	test("非 PM 域（undefined/global/steward）维持原口径：deliverCount 含提问", () => {
		const withQ = { tab: "w", phase: "running", deliverCount: 3, unacked: new Map([["d1", { kind: "提问" }]]) };
		assert.equal(wakeRowKey(withQ), "w|running|d3");
		assert.equal(wakeRowKey(withQ, { kind: "steward" }), "w|running|d3");
		assert.equal(wakeRowKey(withQ, pmScope), "w|running|d0", "仅 PM 域剥离提问维度");
	});
	test("本域工人变化（结论投递未处置）→ 指纹照常翻转", () => {
		const before = wakeRowKey({ tab: "home-w1", phase: "running", deliverCount: 1, unacked: new Map() }, pmScope);
		const after = wakeRowKey(
			{ tab: "home-w1", phase: "running", deliverCount: 2, unacked: new Map([["d2", { kind: "结论" }]]) },
			pmScope,
		);
		assert.notEqual(before, after);
	});
});

describe("唤醒域严格化：异常信号集按域过滤（filterAnomalyLabelsByScope）", () => {
	test("他项目异常信号不进 PM 域指纹；本域信号保留", () => {
		const labels = new Set(["other-w2", "home-w1"]);
		const kept = filterAnomalyLabelsByScope(labels, pmScope, labelMap);
		assert.deepEqual([...kept].sort(), ["home-w1"]);
	});
	test("registry 失明（projectByLabel undefined）→ 保守保留全部", () => {
		const labels = new Set(["other-w2"]);
		const kept = filterAnomalyLabelsByScope(labels, pmScope, undefined);
		assert.deepEqual([...kept], ["other-w2"]);
	});
	test("非 PM 域调用无此函数路径（board.ts 仅 pm 域走过滤），纯函数对空域输入仍稳", () => {
		assert.deepEqual([...filterAnomalyLabelsByScope(new Set(), pmScope, labelMap)], []);
	});
});
