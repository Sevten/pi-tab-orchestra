/**
 * 死 tab 结构化寻址单测（2026-11-22 拍板单）：
 * tab_message / tab_steer 寻址已关闭 tab 时，报错必须升级为结构化建议——
 * 目标会话 label/sessionId、关闭时间与原因、三选一建议在场；真未知窗口
 * （registry 与事件日志皆无身份）保持裸报错不虚构。不自动复活、不寄存。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findDeadTabIdentity, formatDeadTabMessage, readAllTabEvents, DEAD_TAB_ADVICE } from "../domain/dead-tab-lookup.ts";
import { appendEvent } from "../core/events.ts";
import type { TabRecord } from "../domain/registry.ts";
import type { TabEvent } from "../core/events.ts";

function tempRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "pps-dead-tab-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	return dir;
}

function writeEvents(root: string, slug: string, events: Array<Partial<TabEvent>>): void {
	const dir = join(root, "events", slug);
	mkdirSync(dir, { recursive: true });
	for (const e of events) {
		// appendEvent 直接写 events.jsonl（测试隔离根已由 tempRoot 设定）
		const ev = appendEvent(dir, e as never);
		assert.ok(ev.id);
	}
}

const closedRow: TabRecord = {
	windowId: "@55",
	label: "worker-a",
	project: "/opt/workspace/projects/demo",
	sessionFile: "/x/sessions/--demo--/2026-11-22T01-00-00-000Z_01a1ffff-aaaa-4bbb-8ccc-ddddeeeeffff.jsonl",
	sessionId: "01a1ffff-aaaa-4bbb-8ccc-ddddeeeeffff",
	createdAt: "2026-11-22T01:00:00.000Z",
};

test("①registry 行 + close 事件 → 结构化身份命中（label/sessionId/关闭原因全在）", () => {
	const root = tempRoot();
	try {
		writeEvents(root, "demo", [
			{ type: "spawn", tab: "worker-a", sessionId: closedRow.sessionId, project: "/opt/workspace/projects/demo" },
			{
				type: "close",
				tab: "worker-a",
				sessionId: closedRow.sessionId,
				project: "/opt/workspace/projects/demo",
				reason: "任务交付验收通过，无遗留",
				closedBy: "kill-window",
				forced: true,
				at: "2026-11-22T06:01:49.121Z",
			},
		]);
		const events = readAllTabEvents(root);
		const hit = findDeadTabIdentity("@55", [closedRow], events);
		assert.ok(hit);
		assert.equal(hit.label, "worker-a");
		assert.equal(hit.sessionId, "01a1ffff-aaaa-4bbb-8ccc-ddddeeeeffff");
		assert.equal(hit.closedAt, "2026-11-22T06:01:49.121Z");
		assert.equal(hit.closeReason, "任务交付验收通过，无遗留");
		assert.equal(hit.forced, true);

		const msg = formatDeadTabMessage(hit);
		assert.match(msg, /worker-a/);
		assert.match(msg, /01a1ffff-aaaa-4bbb-8ccc-ddddeeeeffff/);
		assert.match(msg, /任务交付验收通过，无遗留/);
		assert.match(msg, /CLOSED \(not running\)/);
		assert.match(msg, /tab_reopen sessionId=/);
		assert.match(msg, /tab_spawn mode=adopt/);
		assert.match(msg, /tab_spawn mode=clean/);
		assert.match(msg, /Iron rule/);
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(root, { recursive: true, force: true });
	}
});

test("②registry 行已清但事件留身份（含 windowId 命中路径）→ 仍命中", () => {
	const root = tempRoot();
	try {
		writeEvents(root, "demo", [
			{ type: "exit", tab: "worker-b", sessionId: "01a1eeee-bbbb-4bbb-8ccc-ddddeeeeffff", by: "idle-exit", reason: "idle 30min", windowId: "@77" },
		]);
		const hit = findDeadTabIdentity("@77", [], readAllTabEvents(root));
		assert.ok(hit, "事件流 windowId 命中应兜底定位已退会话");
		assert.equal(hit.label, "worker-b");
		assert.equal(hit.sessionId, "01a1eeee-bbbb-4bbb-8ccc-ddddeeeeffff");
		assert.equal(hit.closedBy, "idle-exit");
		assert.equal(hit.closeReason, "idle 30min");
		const msg = formatDeadTabMessage(hit);
		assert.match(msg, /tab_spawn mode=adopt/); // 三选一建议在场
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(root, { recursive: true, force: true });
	}
});

test("③close 优先于 exit（同会话两条终态事件取最新 close 的真值）", () => {
	const root = tempRoot();
	try {
		writeEvents(root, "demo", [
			{ type: "exit", tab: "worker-c", sessionId: "01a1dddd-cccc-4bbb-8ccc-ddddeeeeffff", at: "2026-11-22T05:00:00.000Z" },
			{ type: "close", tab: "worker-c", sessionId: "01a1dddd-cccc-4bbb-8ccc-ddddeeeeffff", reason: "origin 处置", at: "2026-11-22T06:30:00.000Z", forced: false },
		]);
		const row: TabRecord = { windowId: "@88", label: "worker-c", project: "/p", createdAt: "2026-11-22T04:00:00.000Z" };
		const hit = findDeadTabIdentity("@88", [row], readAllTabEvents(root));
		assert.ok(hit);
		assert.equal(hit.closedAt, "2026-11-22T06:30:00.000Z");
		assert.equal(hit.closeReason, "origin 处置");
		assert.equal(hit.forced, false);
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(root, { recursive: true, force: true });
	}
});

test("④真未知窗口（registry 与事件皆无）→ null，调用方保持裸报错不虚构", () => {
	const root = tempRoot();
	try {
		writeEvents(root, "demo", [{ type: "spawn", tab: "someone-else", sessionId: "01a1cccc-dddd-4bbb-8ccc-ddddeeeeffff" }]);
		assert.equal(findDeadTabIdentity("@999", [], readAllTabEvents(root)), null);
		assert.equal(findDeadTabIdentity("@999", [closedRow], readAllTabEvents(root)), null, "windowId 不匹配即未知");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(root, { recursive: true, force: true });
	}
});

test("⑤events 目录不存在 → 空事件流（不抛）；无事件但有行 → 身份命中无关闭信息", () => {
	const root = mkdtempSync(join(tmpdir(), "pps-dead-tab-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
	try {
		assert.deepEqual(readAllTabEvents(root), []);
		const hit = findDeadTabIdentity("@55", [closedRow], []);
		assert.ok(hit);
		assert.equal(hit.label, "worker-a");
		assert.equal(hit.closedAt, undefined);
		const msg = formatDeadTabMessage(hit);
		assert.match(msg, /worker-a/);
		assert.match(msg, new RegExp(DEAD_TAB_ADVICE.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(root, { recursive: true, force: true });
	}
});

test("⑥事件日志损坏 slug 跳过（宁缺勿假，不炸）", () => {
	const root = tempRoot();
	try {
		mkdirSync(join(root, "events", "broken"), { recursive: true });
		writeFileSync(join(root, "events", "broken", "events.jsonl"), "{not json}\n");
		writeEvents(root, "good", [{ type: "exit", tab: "worker-b", sessionId: "01a1eeee-bbbb-4bbb-8ccc-ddddeeeeffff", windowId: "@77" }]);
		const events = readAllTabEvents(root);
		assert.ok(events.length >= 1);
		assert.ok(findDeadTabIdentity("@77", [], events));
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(root, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ */
/* 工具级接线：tab_message / tab_steer 对死 tab 返回结构化建议           */
/* ------------------------------------------------------------------ */

test("⑦工具接线：tab_message 寻址死 tab → 结构化建议（含 label/sessionId/三选一）", async () => {
	// 死 tab：registry 曾有行（已随 close 清账）+ close 事件留身份。
	const root = tempRoot();
	const regFile = join(root, "tabs.json");
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	try {
		const { openRegistry } = await import("../domain/registry.ts");
		const { appendEvent } = await import("../core/events.ts");
		const slug = join(root, "events", "demo");
		mkdirSync(slug, { recursive: true });
		appendEvent(slug, {
			type: "close", tab: "worker-dead", project: "/opt/workspace/projects/demo",
			sessionId: "01a1ffff-aaaa-4bbb-8ccc-ddddeeeeffff",
			reason: "任务交付验收通过", closedBy: "kill-window", forced: true, windowId: "@55",
		});
		// tools/communication.ts 的 deadTabError 走 openRegistry().load()（registryPath
		// 逐调用读 env 覆盖）；load 不清账，死行按行内 windowId 命中。
		openRegistry().upsert({
			windowId: "@55", label: "worker-dead", project: "/opt/workspace/projects/demo",
			sessionFile: "/x/2026-11-22T01-00-00Z_01a1ffff-aaaa-4bbb-8ccc-ddddeeeeffff.jsonl",
			sessionId: "01a1ffff-aaaa-4bbb-8ccc-ddddeeeeffff", createdAt: new Date().toISOString(),
		});

		// 装注册面：只为了拿到 tab_message / tab_steer 的 execute。
		const tools = new Map<string, { execute: (...a: never[]) => Promise<unknown> }>();
		const { registerCommunicationTools } = await import("../tools/communication.ts");
		const api = {
			registerTool(t: { name: string; execute: (...a: never[]) => Promise<unknown> }) {
				tools.set(t.name, t);
			},
		};
		const fakeState = { mailboxDir: join(root, "mailbox"), mySessionId: "origin-x", board: { list: () => [], remove: () => {} }, tmux: { listWindows: async () => [{ windowId: "@1", paneId: "p1", index: 1, name: "other", dead: false, active: false, currentCommand: "pi", currentPath: "/tmp" }] } };
		(registerCommunicationTools as unknown as (pi: unknown, s: unknown) => void)(api, fakeState);

		const run = async (name: string, params: Record<string, unknown>) => {
			// CI 密封（2026-12-02）：工具入口守卫 insideTmux() 读进程级 TMUX env——CI runner
			// 不在 tmux 内恒拒。用例考的是死 tab 寻址建议不是 tmux 门槛；注入 scoped env
			//（fixture 化本机在册状态），用后逐字段恢复。
			const savedTmux = process.env.TMUX;
			const savedPane = process.env.TMUX_PANE;
			process.env.TMUX = process.env.TMUX ?? "pps-test-fake";
			process.env.TMUX_PANE = process.env.TMUX_PANE ?? "%1";
			try {
				const res = (await tools.get(name)!.execute("t" as never, params as never, undefined as never, undefined as never, {} as never)) as { content?: Array<{ text?: string }> };
				return (res.content ?? []).map((c) => c.text ?? "").join("\n");
			} finally {
				if (savedTmux === undefined) delete process.env.TMUX; else process.env.TMUX = savedTmux;
				if (savedPane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = savedPane;
			}
		};

		// tab_message：死 tab → 结构化建议（不下发、不寄存）。
		const msg = await run("tab_message", { tab: "worker-dead", message: "hello" });
		assert.match(msg, /worker-dead/);
		assert.match(msg, /01a1ffff-aaaa-4bbb-8ccc-ddddeeeeffff/);
		assert.match(msg, /任务交付验收通过/);
		assert.match(msg, /tab_reopen sessionId=/);
		assert.match(msg, /tab_spawn mode=adopt/);
		assert.match(msg, /tab_spawn mode=clean/);
		assert.match(msg, /CLOSED/);
		// 不落邮箱（不寄存拍板）：死 tab 下行零落盘。
		assert.equal(existsSync(join(root, "mailbox")) ? readdirSync(join(root, "mailbox")).filter((n) => n.startsWith("dl-")).length : 0, 0, "死 tab 投递不落邮箱");

		// tab_steer 同款结构化报错。
		const steerMsg = await run("tab_steer", { tab: "worker-dead", message: "nudge" });
		assert.match(steerMsg, /worker-dead/);
		assert.match(steerMsg, /tab_spawn mode=adopt/);

		// 真未知目标：寻址层 no-match 报错（不虚构身份）。
		const unknownMsg = await run("tab_message", { tab: "no-such-tab-anywhere", message: "x" });
		assert.match(unknownMsg, /no managed tab matches/);
		assert.doesNotMatch(unknownMsg, /tab_reopen sessionId=/);
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(root, { recursive: true, force: true });
	}
});
