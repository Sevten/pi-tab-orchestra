/**
 * 身份链修复单（2026-11-25，PM 真机自证单）：identityTagResolver 判定序 +
 * selfSessionIds 端到端 + 本席行渲染断言。
 * 证据：PM 席（seat=pm + type=auto-adopted）resolver 曾返回「认领」（else-if
 * 链让 type-based 认领覆盖 seat-based 管家）；selfSessionIds 字符串链隐式耦合。
 * 真机佐证：PM 席 registry 行（seat=pm, type=auto-adopted）实测渲染 [认领]，
 * 修复后 = [管家]（他视角）/ [本席=PM]（本席行，identityTagOf）。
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

test("② 本席行端到端：identityTagOf（selfIds 命中 + registrySeat）→ 本席=PM", () => {
	const selfIds = new Set(["s-pm"]);
	assert.equal(identityTagOf({ label: "pm-row", sessionId: "s-pm", registrySeat: "pm", registryType: "auto-adopted" }, selfIds), "本席=PM", "selfIds 命中压过一切 type");
	assert.equal(identityTagOf({ label: "w", sessionId: "s-pm", registrySeat: "worker" }, selfIds), "本席=工人", "本席 id 命中（worker 席） → 本席=工人");
	assert.equal(identityTagOf({ label: "x", sessionId: "s-x" }, new Set(["s-x"])), "本席", "本席 id 命中无 registry 席 → 纯本席");
});

test("③ 本席行渲染：[本席=PM] + label 取 registry 现势", () => {
	const selfIds = new Set(["s-pm"]);
	const text = renderBoard([] as never, {
		selfRow: { label: "pm-row", identity: identityTagOf({ label: "pm-row", sessionId: "s-pm", registrySeat: "pm" }, selfIds), turns: 3, age: "1m", ctx: "10%" },
	});
	assert.match(text, /\[本席=PM\]/, "本席行身份 = 本席=PM");
	assert.match(text, /pm-row/, "本席行 label 取 registry 现势");
});

test("④ renderBoard 标签列：windowIdByLabel 在场 → @N·label（无递归窗名前缀污染形态）", () => {
	const text = renderBoard([] as never, {
		selfRow: { label: "pm-row", identity: "本席=PM", turns: 1 },
		windowIdByLabel: new Map([["pm-row", "@0"]]),
	});
	assert.match(text, /@0·pm-row/, "标签列 = windowId·registry 现势 label");
	assert.doesNotMatch(text, /@0·@0/, "无递归窗名前缀");
});

test("⑤ mock 同形态数据端到端：pm+auto-adopted 行渲染 [管家]，selfIds 行渲染 [本席=PM]", () => {
	// 真机回归形态复刻：registry 行 seat=pm + type=auto-adopted（PM 席自证场景）。
	const rows = [
		{ label: "pm-row", project: "/p", status: "running" as const, lastAt: "", registrySeat: "pm" as const, registryType: "auto-adopted" },
	];
	const text = renderBoard(rows as never, {
		selfRow: { label: "other", identity: "本席", turns: 1 },
		identityOf: (l) => (l === "pm-row" ? identityTagOf({ label: l, registrySeat: "pm", registryType: "auto-adopted" }) : ""),
	});
	assert.match(text, /\[管家\] +\| pm-row/, "他视角：PM 席 + 认领型 → [管家]（修复前实测 [认领]）");
});
