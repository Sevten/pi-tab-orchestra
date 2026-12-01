/**
 * 身份链修复单（2026-11-25，PM 真机自证单）：identityTagResolver 判定序 +
 * selfSessionIds 端到端 + 本席行渲染断言。
 * 证据：PM 席（seat=pm + type=auto-adopted）resolver 曾返回「认领」（else-if
 * 链让 type-based 认领覆盖 seat-based 管家）；selfSessionIds 字符串链隐式耦合。
 * 真机佐证：PM 席 registry 行（seat=pm, type=auto-adopted）实测渲染 [认领]，
 * 修复后 = [管家]（他视角）/ [本席=管家]（本席行，identityTagOf）。
 * 2026-11-26 看板取数面归一单③：selfRow 自监控行退役——本席窗即 registry 行，
 * 渲染断言改走 selfIds/selfIdentityTag 合并集形态。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { identityTagOf, renderBoard } from "../domain/board/board-render.ts";

test("① identityTagOf 判定序：seat=pm + type=auto-adopted → 管家（认领不得覆盖 seat）；worker 席收平恒 [工人]", () => {
	assert.equal(identityTagOf({ label: "x", registrySeat: "pm", registryType: "auto-adopted" }), "管家", "PM 席恒管家");
	assert.equal(identityTagOf({ label: "x", registrySeat: "pm", registryManual: true }), "管家", "manual 同不覆盖");
	assert.equal(identityTagOf({ label: "x", registrySeat: "worker", registryType: "auto-adopted" }), "工人", "worker 席收平：认领不再显示（2026-11-25 拍板）");
	assert.equal(identityTagOf({ label: "y", registrySeat: "worker" }), "工人", "worker 裸 → [工人]");
	assert.equal(identityTagOf({ label: "x", registryType: "auto-adopted" }), "", "无 seat 标记时不再按 type 兜底显示（细分收平）");
});

test("② 本席行端到端：identityTagOf（selfIds 命中 + registrySeat）→ 本席=管家", () => {
	const selfIds = new Set(["s-pm"]);
	assert.equal(identityTagOf({ label: "pm-row", sessionId: "s-pm", registrySeat: "pm", registryType: "auto-adopted" }, selfIds), "本席=管家", "selfIds 命中压过一切 type");
	assert.equal(identityTagOf({ label: "w", sessionId: "s-pm", registrySeat: "worker" }, selfIds), "本席=工人", "本席 id 命中（worker 席） → 本席=工人");
	assert.equal(identityTagOf({ label: "x", sessionId: "s-x" }, new Set(["s-x"])), "本席", "本席 id 命中无 registry 席 → 纯本席");
});

test("③ 本席单行渲染：selfIds 命中行身份换 [本席=管家]（selfRow 自监控行已退役）", () => {
	const rows = [
		{ label: "pm-row", project: "/p", status: "running" as const, lastAt: "", sessionId: "s-pm" },
		{ label: "w-1", project: "/p", status: "running" as const, lastAt: "", sessionId: "s-w" },
	];
	const text = renderBoard(rows as never, {
		selfIds: new Set(["s-pm"]),
		selfIdentityTag: "本席=管家",
	});
	assert.match(text, /本席=管家 +\| pm-row/, "本席行 = registry 行本身，身份 本席=管家（去方括号形态）");
	assert.ok(!/\[\] +\|/.test(text.split("\n").find((l) => l.includes("pm-row")) ?? ""), "无第二行 selfRow 形态");
	const wLine = text.split("\n").find((l) => l.includes("w-1"));
	assert.ok(wLine && !wLine.includes("本席"), "他席行不受 selfIds 污染");
});

test("④ renderBoard 标签列：只显任务 slug（标签列瘦身单 2026-12-01）；序号列 = T 号（窗 id 退役单 2026-12-01）", () => {
	const rows = [{ label: "pm-row", project: "/p", status: "running" as const, lastAt: "", sessionId: "s-pm" }];
	const text = renderBoard(rows as never, {
		selfIds: new Set(["s-pm"]),
		selfIdentityTag: "本席=管家",
		tabIdByLabel: new Map([["pm-row", "T0"]]),
	});
	assert.match(text, /T0 +\|/, "序号列 = T 号（寻址面唯一取数）");
	assert.match(text, /\| pm-row +\|/, "标签列 = 任务 slug（无寻址段前缀）");
	assert.doesNotMatch(text, /T0·/, "标签列无寻址段前缀");
});

test("⑤ mock 同形态数据端到端：pm+auto-adopted 行渲染 [管家]（他视角）", () => {
	// 真机回归形态复刻：registry 行 seat=pm + type=auto-adopted（PM 席自证场景）。
	const rows = [
		{ label: "pm-row", project: "/p", status: "running" as const, lastAt: "", registrySeat: "pm" as const, registryType: "auto-adopted" },
	];
	const text = renderBoard(rows as never, {
		identityOf: (l) => (l === "pm-row" ? identityTagOf({ label: l, registrySeat: "pm", registryType: "auto-adopted" }) : ""),
	});
	assert.match(text, /管家 +\| pm-row/, "他视角：PM 席 + 认领型 → 管家（去方括号形态；修复前实测 [认领]）");
});

test("⑥ 预算标记退役（budget-tag-retire 2026-11-27）：本席行不再旁缀「豁免 N · 拒 N」，轮数/上下文并入不受影响，他席行同样无标记", () => {
	const rows = [
		{ label: "pm-row", project: "/p", status: "running" as const, lastAt: "", sessionId: "s-pm" },
		{ label: "w-1", project: "/p", status: "running" as const, lastAt: "", sessionId: "s-w" },
	];
	const text = renderBoard(rows as never, {
		selfIds: new Set(["s-pm"]),
		selfIdentityTag: "本席=管家",
		selfBudget: { turns: 7, ctx: "42%" },
	});
	const selfLine = text.split("\n").find((l) => l.includes("pm-row")) ?? "";
	assert.ok(!selfLine.includes("豁免") && !selfLine.includes("拒"), "本席行无预算标记（已退役）");
	assert.match(selfLine, /7轮/, "轮数并入不受影响");
	const wLine = text.split("\n").find((l) => l.includes("w-1")) ?? "";
	assert.ok(!wLine.includes("豁免"), "他席行无预算标记");
});
