/**
 * P1 1.4：跑题回合上交 + 本地立即清（DESIGN-STEWARDS §7）。
 *
 * 锁四件事：
 * 1. 上交正文 `[经X-管家上交·时间]` 机械拼装且出处可 grep，进大管家 mailbox
 * 2. 本地 span 标记使压缩摘要剔除该块；未标记回合不受影响（阴性对照）
 * 3. 面包屑行仍存（回切指针不受立即清影响）
 * 4. 上交武装条件：仅 PM 身份（enter 回溯有指针）；steward 自路由不上交不置位
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	BREADCRUMB_ENTER,
	BREADCRUMB_ROUTE_CLEAR,
	applyRouteClear,
	buildRouteHandoverText,
	collectRouteClearTexts,
	findLastEnter,
	isRouteHandoverText,
	messageText,
	resolveRouteBack,
	type EntryLike,
	type RouteClearMarker,
} from "../core/breadcrumbs.ts";
import { runRoute } from "../tools/route.ts";
import type { TabRecord } from "../domain/ownership.ts";

// 上交 downlink 双写事件——状态根必须显式隔离（绝不写生产根；全量跑时本文件
// 可能先于 route.test.ts 载入，不能依赖它置位）。
const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-route-clear-"));
// 泄漏哨兵底座：测试自声明 test env（不依赖 npm wrapper 的 NODE_ENV），
	// 使 test-guard 的「写生产根即抛」护栏在这些文件里无条件生效。
	process.env.PI_PPS_TEST = "1";
	process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE_ROOT;

const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "proj-a-abc123",
	project: "/proj/a",
	createdAt: "t",
	...over,
});

function fakeTmux() {
	const calls: string[] = [];
	return {
		calls,
		listWindows: async () => [
			{ windowId: "@self", paneId: "%1", index: 0, name: "steward", dead: false, active: true, currentCommand: "pi", currentPath: "/proj/a" },
			{ windowId: "@tgt", paneId: "%2", index: 1, name: "proj-b-def456", dead: false, active: false, currentCommand: "pi", currentPath: "/proj/b" },
		],
		focusTab: async (w: string) => {
			calls.push(`focus:${w}`);
			return true;
		},
	};
}

/* 1) 上交正文机械拼装、出处可 grep -------------------------------------- */

test("buildRouteHandoverText: [经X-管家上交·时间] 格式，isRouteHandoverText 可 grep", () => {
	const t = buildRouteHandoverText("pps", "2026-11-15T13:00:00.000Z", "看看看板", "已切到 pps 现场");
	assert.equal(
		t,
		'[经pps-管家上交·2026-11-15T13:00:00.000Z] 用户："看看看板" pps-管家："已切到 pps 现场"',
	);
	assert.ok(isRouteHandoverText(t));
	assert.ok(isRouteHandoverText(`前言 ${t} 后语`), "embedded still greppable");
	assert.equal(isRouteHandoverText("普通对话"), false);
	assert.equal(isRouteHandoverText(undefined), false);
});

test("messageText: string 与 text-part 数组两种 content 形态都可投影", () => {
	assert.equal(messageText({ role: "user", content: "hello" }), "hello");
	assert.equal(
		messageText({ role: "assistant", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }),
		"ab",
	);
	assert.equal(messageText(undefined), "");
});

/* 2) 压缩钩子核心：标记剔除 + 阴性对照 ---------------------------------- */

const USER_TEXT = "帮我看看 pps 的看板";
const REPLY_TEXT = "已切到 pps 现场，直接和它聊";

test("applyRouteClear: 命中已标记 span 的消息被替换为占位；未标记回合原样（阴性对照）", () => {
	const messages = [
		{ role: "user", content: "早前的问题：项目结构是什么" },
		{ role: "assistant", content: "项目结构是五层。" },
		{ role: "user", content: USER_TEXT },
		{ role: "assistant", content: REPLY_TEXT },
	];
	const { messages: out, removed } = applyRouteClear(
		messages,
		{ userTexts: [USER_TEXT], assistantTexts: [REPLY_TEXT] },
		"[路由回合已上交大管家]",
	);
	assert.equal(removed, 2, "exactly the marked pair removed");
	// 占位恰好一条、位置在剔除点
	assert.equal(out.length, 3);
	assert.deepEqual(out[0], messages[0], "unmarked user turn untouched");
	assert.deepEqual(out[1], messages[1], "unmarked assistant turn untouched");
	assert.deepEqual(out[2], { role: "user", content: "[路由回合已上交大管家]" });
	// 多个命中回合也只插一条占位
	const again = applyRouteClear(
		[...messages, { role: "user", content: `${USER_TEXT}（第二次）` }],
		{ userTexts: [USER_TEXT], assistantTexts: [] },
		"[p]",
	);
	assert.equal(again.removed, 2);
	assert.equal(again.messages.filter((m) => messageText(m) === "[p]").length, 1);
});

test("applyRouteClear: 无标记时零接触（红线：只作用于已标记 span）", () => {
	const messages = [{ role: "user", content: "随便什么话" }];
	const { messages: out, removed } = applyRouteClear(messages, { userTexts: [], assistantTexts: [] }, "[p]");
	assert.equal(removed, 0);
	assert.equal(out, messages as unknown[], "same array reference — zero touch");
});

test("collectRouteClearTexts: 从会话条目收集标记文本，面包屑等其他 custom 条目不受影响", () => {
	const clearMarker: RouteClearMarker = { at: "t", userText: USER_TEXT, assistantText: REPLY_TEXT, target: "proj-b" };
	const entries: EntryLike[] = [
		{ type: "custom", customType: BREADCRUMB_ROUTE_CLEAR, data: clearMarker },
		// 路由边面包屑（立即清不动它——回切指针仍存）
		{ type: "custom", customType: "project-switch-route", data: { source: { cwd: "/steward", sessionId: "s1" }, via: { cwd: "/steward", sessionId: "s1" }, target: { cwd: "/proj/b", sessionId: "proj-b" }, at: "t" } },
		{ type: "custom", customType: BREADCRUMB_ENTER, data: { from: { cwd: "/steward", sessionId: "s1" }, at: "t" } },
		{ type: "custom", customType: "unrelated", data: { userText: "NOT-MARKED" } },
	];
	const texts = collectRouteClearTexts(entries);
	assert.deepEqual(texts, { userTexts: [USER_TEXT], assistantTexts: [REPLY_TEXT] });
	// 面包屑行仍存：enter 回溯与回切解析不受立即清影响
	assert.equal(findLastEnter(entries)?.from.sessionId, "s1");
	assert.deepEqual(resolveRouteBack(entries, { sessionId: "proj-b" }), { cwd: "/steward", sessionId: "s1" });
});

/* 3) 上交武装条件 -------------------------------------------------------- */

function setup(depsOver: Record<string, unknown>, project = "/proj/a") {
	const tmux = fakeTmux();
	const dir = mkdtempSync(join(tmpdir(), "pps-clear-"));
	const deps = {
		tmux,
		registry: { load: () => [rec({ windowId: "@self", label: "pm-a", project }), rec({ windowId: "@tgt", label: "proj-b-def456", project: "/proj/b", sessionId: "b-1" })] },
		mailboxDir: dir,
		self: { label: "pm-a", project, sessionId: "pm-1", file: "/s/pm.jsonl", windowId: "@self" },
		appendRouteEntry: () => {},
		onRouteClear: (_info: { at: string; userText: string; targetLabel: string; steward: { cwd: string; sessionId?: string; file?: string } }) => {},
		now: () => new Date("2026-11-15T13:00:00.000Z"),
		...depsOver,
	};
	return { tmux, dir, deps };
}

test("runRoute: PM 身份（enter 回溯有指针）→ 路由成功置位待上交", async () => {
	const { dir, deps } = setup({
		stewardRef: { cwd: "/steward", sessionId: "steward-1", file: "/s/steward.jsonl" },
	});
	try {
		let armed: { userText: string; steward: unknown } | undefined;
		deps.onRouteClear = (info: { userText: string; steward: unknown }) => {
			armed = info;
		};
		const out = await runRoute(deps as never, { target: "/proj/b", message: USER_TEXT });
		assert.equal(out.ok, true);
		assert.ok(armed, "handover armed");
		assert.ok(armed!.userText === USER_TEXT);
		assert.deepEqual(armed!.steward, { cwd: "/steward", sessionId: "steward-1", file: "/s/steward.jsonl" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runRoute: steward 自路由（无 enter 指针）→ 不置位上交（大管家侧留自己回合）", async () => {
	const { dir, deps } = setup({ stewardRef: null });
	try {
		let armed = false;
		deps.onRouteClear = () => {
			armed = true;
		};
		const out = await runRoute(deps as never, { target: "/proj/b", message: "现场看一下" });
		assert.equal(out.ok, true);
		assert.equal(armed, false, "no handover without a steward pointer");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
