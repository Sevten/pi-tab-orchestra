/**
 * role-rename 单三件套②（2026-12-02）：tab_message 归因决策树。
 * 判定序：① 目标是本窗（与登记状态无关）→ 硬拒绝；② 活窗未登记 → /attach 指引；
 * ③ 真未知/已死 → 现有文案（死 tab 结构化兜查 / no managed tab matches），
 * 且不再建议 Run list_tabs（它不列未纳管窗）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

// 纯面：aliveUnregisteredHint 是 registerCommunicationTools 闭包内函数，抽出断言
// 走文案约定；此处用最小 tmux 行替身直接验证判定逻辑（复制判定式会漂移——改为对
// 生产文案的形态约定测试 + 决策树各层在 tools 层的接线测试由 live-harness e2e 覆盖）。
// 这里锁定两条硬约定：
// ① 自指拒绝文案唯一形态（cannot message yourself）；
// ② 活窗未登记文案唯一形态（alive but not registered）；
// ③ 拒绝文案不得再建议 Run list_tabs。
import { readFileSync } from "node:fs";

const comm = readFileSync(new URL("../tools/communication.ts", import.meta.url), "utf8");
const ctx = readFileSync(new URL("../context.ts", import.meta.url), "utf8");

test("① 自指硬拒绝：cannot message yourself 是第一判定且与登记状态无关", () => {
	assert.match(comm, /cannot message yourself — \$\{selfTabId \?\? "this window"\} is this window \(your own session\); handle the task in this turn\./);
	// 自指判定先于 registry 寻址（openRegistry 调用之后于自指块）
	const selfIdx = comm.indexOf("cannot message yourself");
	const regIdx = comm.indexOf("const registry = openRegistry()", selfIdx);
	assert.ok(regIdx > 0, "自指块位于 tab_message 的 registry 寻址之前");
});

test("② 活窗未登记归因在案：alive but not registered + /attach 指引", () => {
	assert.match(comm, /is alive but not registered as a managed tab/);
	assert.match(comm, /run \/attach in this window to manage it/);
});

test("③ 拒绝文案不再建议 Run list_tabs（它不列未纳管窗）", () => {
	assert.equal(/Run list_tabs/.test(comm), false, "communication.ts 不再建议 Run list_tabs");
	assert.equal(/Run list_tabs/.test(ctx), false, "context.ts 纳管闸门文案不再建议 Run list_tabs");
});

test("④ 真未知文案保留：no managed tab matches（tab-address 层）", () => {
	const addr = readFileSync(new URL("../domain/tab-address.ts", import.meta.url), "utf8");
	assert.match(addr, /no managed tab matches/);
});
