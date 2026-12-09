/**
 * 身份链修复单（2026-11-25，PM 真机自证单）：identityTagResolver 判定序 +
 * selfSessionIds 端到端 + 本会话行渲染断言。
 * 证据：PM（role=pm + type=auto-adopted）resolver 曾返回「认领」（else-if
 * 链让 type-based 认领覆盖 role-based 管家）；selfSessionIds 字符串链隐式耦合。
 * 真机佐证：PM registry 行（role=pm, type=auto-adopted）实测渲染 [认领]，
 * 修复后 = [管家]（他视角）/ [管家（本会话）]（本会话行，identityTagOf）。
 * 2026-11-26 看板取数面归一单③：selfRow 自监控行退役——本会话窗即 registry 行，
 * 渲染断言改走 selfIds/selfIdentityTag 合并集形态。
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { identityTagOf, renderBoard } from "../domain/board/board-render.ts";

test("① identityTagOf 判定序：role=pm + type=auto-adopted → 管家（认领不得覆盖 role）；worker收平恒 [工人]", () => {
	assert.equal(identityTagOf({ label: "x", registryRole: "pm", registryType: "auto-adopted" }), "管家", "PM恒管家");
	assert.equal(identityTagOf({ label: "x", registryRole: "pm", registryManual: true }), "管家", "manual 同不覆盖");
	assert.equal(identityTagOf({ label: "x", registryRole: "worker", registryType: "auto-adopted" }), "工人", "worker收平：认领不再显示（2026-11-25 拍板）");
	assert.equal(identityTagOf({ label: "y", registryRole: "worker" }), "工人", "worker 裸 → [工人]");
	assert.equal(identityTagOf({ label: "x", registryType: "auto-adopted" }), "", "无 role 标记时不再按 type 兜底显示（细分收平）");
});

test("② 本会话行端到端：identityTagOf（selfIds 命中 + registryRole）→ 管家（本会话）", () => {
	const selfIds = new Set(["s-pm"]);
	assert.equal(identityTagOf({ label: "pm-row", sessionId: "s-pm", registryRole: "pm", registryType: "auto-adopted" }, selfIds), "管家（本会话）", "selfIds 命中压过一切 type");
	assert.equal(identityTagOf({ label: "w", sessionId: "s-pm", registryRole: "worker" }, selfIds), "工人（本会话）", "本会话 id 命中（worker） → 工人（本会话）");
	assert.equal(identityTagOf({ label: "x", sessionId: "s-x" }, new Set(["s-x"])), "本会话", "本会话 id 命中无 registry 角色 → 纯本会话");
});

test("③ 本会话单行渲染：selfIds 命中行身份换 [管家（本会话）]（selfRow 自监控行已退役）", () => {
	const rows = [
		{ label: "pm-row", project: "/p", status: "running" as const, lastAt: "", sessionId: "s-pm" },
		{ label: "w-1", project: "/p", status: "running" as const, lastAt: "", sessionId: "s-w" },
	];
	const text = renderBoard(rows as never, {
		selfIds: new Set(["s-pm"]),
		selfIdentityTag: "管家（本会话）",
	});
	assert.match(text, /管家（本会话） +\| pm-row/, "本会话行 = registry 行本身，身份 管家（本会话）（去方括号形态）");
	assert.ok(!/\[\] +\|/.test(text.split("\n").find((l) => l.includes("pm-row")) ?? ""), "无第二行 selfRow 形态");
	const wLine = text.split("\n").find((l) => l.includes("w-1"));
	assert.ok(wLine && !wLine.includes("本会话"), "他会话行不受 selfIds 污染");
});

test("④ renderBoard 标签列：只显任务 slug（标签列瘦身单 2026-12-01）；序号列 = T 号（窗 id 退役单 2026-12-01）", () => {
	const rows = [{ label: "pm-row", project: "/p", status: "running" as const, lastAt: "", sessionId: "s-pm" }];
	const text = renderBoard(rows as never, {
		selfIds: new Set(["s-pm"]),
		selfIdentityTag: "管家（本会话）",
		tabIdBySessionId: new Map([["s-pm", "T0"]]),
	});
	assert.match(text, /T0 +\|/, "序号列 = T 号（寻址面唯一取数）");
	assert.match(text, /\| pm-row +\|/, "标签列 = 任务 slug（无寻址段前缀）");
	assert.doesNotMatch(text, /T0·/, "标签列无寻址段前缀");
});

test("⑤ mock 同形态数据端到端：pm+auto-adopted 行渲染 [管家]（他视角）", () => {
	// 真机回归形态复刻：registry 行 role=pm + type=auto-adopted（PM自证场景）。
	const rows = [
		{ label: "pm-row", project: "/p", status: "running" as const, lastAt: "", registryRole: "pm" as const, registryType: "auto-adopted" },
	];
	const text = renderBoard(rows as never, {
		identityOf: (l) => (l === "pm-row" ? identityTagOf({ label: l, registryRole: "pm", registryType: "auto-adopted" }) : ""),
	});
	assert.match(text, /管家 +\| pm-row/, "他视角：PM + 认领型 → 管家（去方括号形态；修复前实测 [认领]）");
});

test("⑥ 预算标记退役（budget-tag-retire 2026-11-27）：本会话行不再旁缀「豁免 N · 拒 N」，轮数/上下文并入不受影响，他会话行同样无标记", () => {
	const rows = [
		{ label: "pm-row", project: "/p", status: "running" as const, lastAt: "", sessionId: "s-pm" },
		{ label: "w-1", project: "/p", status: "running" as const, lastAt: "", sessionId: "s-w" },
	];
	const text = renderBoard(rows as never, {
		selfIds: new Set(["s-pm"]),
		selfIdentityTag: "管家（本会话）",
		selfBudget: { turns: 7, ctx: "42%" },
	});
	const selfLine = text.split("\n").find((l) => l.includes("pm-row")) ?? "";
	assert.ok(!selfLine.includes("豁免") && !selfLine.includes("拒"), "本会话行无预算标记（已退役）");
	assert.match(selfLine, /7步/, "步数并入不受影响");
	const wLine = text.split("\n").find((l) => l.includes("w-1")) ?? "";
	assert.ok(!wLine.includes("豁免"), "他会话行无预算标记");
});
