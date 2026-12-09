/**
 * 唤醒角色门禁（idleRoleGate，board-role-visibility 收严单，2026-11-27 夜用户拍板）：
 * **看板注入只有 PM可见**。手动新增的窗口（无身份进程）与工人一律禁言；
 * 「工人兼派遣来源」不再放行（工人的看板需求由 /tab-board 手动查询保留，人的
 * 通道，不受角色门禁）。
 *
 * 沿革：补录三十·追加单（2026-11-17 拍板 B）原四态含「!dispatched → allow(origin)」
 * 与「worker-dispatcher-live/pending 放行」——那是 identity 未区分手动窗时代的产物；
 * 2026-11-24「无身份≠PM」null 行语义改 worker 后本门未跟上，手动窗因此漏看板
 * （实测）。本单收严：四态 = 手动窗 deny / PM allow / worker deny / legacy deny。
 * 否决必须留痕（wake-gate 事件，调用方职责）。
 */
import "./setup-guard.ts";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { idleRoleGate, type IdleRoleGateInput } from "../domain/board/board-render.ts";

const base: IdleRoleGateInput = { dispatched: true, pinned: undefined };

describe("idleRoleGate（两条注入线同一判定，2026-11-27 收严四态）", () => {
	test("① 手动窗（无派遣标记=无身份进程）→ deny（unmanaged-window）", () => {
		assert.deepEqual(idleRoleGate({ ...base, dispatched: false }), { allow: false, reason: "unmanaged-window" });
	});
	test("② PM（来源=派遣，registry 钉定角色 pm）→ 放行", () => {
		assert.deepEqual(idleRoleGate({ ...base, pinned: "pm" }), { allow: true, reason: "pinned-pm" });
	});
	test("③ 工人（钉定角色 worker）→ 一律禁言（含兼派遣来源场景，worker-pinned）", () => {
		assert.deepEqual(idleRoleGate({ ...base, pinned: "worker" }), { allow: false, reason: "worker-pinned" });
	});
	test("④ 无 role 字段老记录/读不到 → 保守禁言（legacy-no-role）", () => {
		assert.deepEqual(idleRoleGate({ ...base, pinned: undefined }), { allow: false, reason: "legacy-no-role" });
	});
	test("搭便车线（source=input）同判定：手动窗 deny、PM 放行、工人 deny", () => {
		// 纯函数无 source 参数——两条线调用同一判据，此用例锁定语义一致性
		const manual = idleRoleGate({ ...base, dispatched: false });
		const pm = idleRoleGate({ ...base, pinned: "pm" });
		const worker = idleRoleGate({ ...base, pinned: "worker" });
		assert.equal(manual.allow, false);
		assert.equal(pm.allow, true);
		assert.equal(worker.allow, false);
	});
	test("/tab-board 手动查询不受角色门禁（人的通道保留）：门禁仅约束注入线，工具路径无此判定", () => {
		// 结构性断言：tools/board.ts（tab_board 工具）与 commands（/tab-board 命令）
		// 不 import idleRoleGate——门禁是注入线的私产。
		const toolSrc = readFileSync(new URL("../tools/board.ts", import.meta.url), "utf8");
		const cmdSrc = readFileSync(new URL("../commands.ts", import.meta.url), "utf8");
		assert.ok(!toolSrc.includes("idleRoleGate"), "tab_board 工具不含角色门禁");
		assert.ok(!cmdSrc.includes("idleRoleGate"), "/tab-board 命令不含角色门禁");
	});
});

describe("④ 门禁否决留痕（wake-gate 事件）", () => {
	test("logWakeGate：否决 reason 落结构化事件，source 标明注入线", async () => {
		const dir = mkdtempSync(join(tmpdir(), "role-gate-trace-"));
		const KEY = "PI_TAB_ORCHESTRA_STATE_ROOT";
		const prev = process.env[KEY];
		process.env[KEY] = dir;
		try {
			const { logWakeGate, resetWakeGate } = await import("../board/board.ts");
			resetWakeGate();
			logWakeGate("role-gate:worker-pinned", undefined, "idle");
			resetWakeGate(); // 节流窗复位后落第二条（同 reason 不同 source）
			logWakeGate("role-gate:unmanaged-window", undefined, "input");
			const eventsRoot = join(dir, "events");
			const lines: Record<string, string>[] = [];
			for (const d of readdirSync(eventsRoot)) {
				const f = join(eventsRoot, d, "events.jsonl");
				for (const l of readFileSync(f, "utf8").split("\n")) {
					if (l.includes('"wake-gate"')) lines.push(JSON.parse(l) as Record<string, string>);
				}
			}
			assert.ok(lines.some((l) => l.reason === "role-gate:worker-pinned" && l.source === "idle"), "idle 线否决留痕");
			assert.ok(lines.some((l) => l.reason === "role-gate:unmanaged-window" && l.source === "input"), "input 线否决留痕");
		} finally {
			if (prev === undefined) delete process.env[KEY]; else process.env[KEY] = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
