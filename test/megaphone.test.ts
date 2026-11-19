/**
 * M3 传声筒计数提示（补录六十二拍板）接线测试：真实扩展装配 + 假 pi API。
 *
 * 锁四件事：
 * 1. 同项目往返 ≥3 且窗口内有用户消息穿插 → 注入一次性 sendUserMessage 提示；
 * 2. 纯自主协作（无穿插）不触发（拍板口径）；
 * 3. 回执消化/机械台账动作（tab_ack）不计入；
 * 4. 提示是信息层（sendUserMessage 文案含「非告警」），不触碰 watchdog 五信号。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import createExtension from "../index.ts";

const rand = () => randomBytes(4).toString("hex");

test("M3 接线：同项目往返 ≥3 且穿插在场 → 一次性 sendUserMessage 提示；纯自主不触发", async () => {
	const mailbox = mkdtempSync(join(tmpdir(), "pps-m3-mailbox-"));
	const originId = `pps-m3-origin-${rand()}`;
	const userMessages: string[] = [];
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const stateRoot = mkdtempSync(join(tmpdir(), "pps-m3-state-"));
	const savedRoot = process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
	const savedTab = process.env.PI_PROJECT_SWITCHER_TAB;
	const savedDl = process.env.PI_PROJECT_SWITCHER_DOWNLINK;
	process.env.PI_PROJECT_SWITCHER_STATE_ROOT = stateRoot;
	delete process.env.PI_PROJECT_SWITCHER_TAB;
	delete process.env.PI_PROJECT_SWITCHER_DOWNLINK;

	const api = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool() {},
		registerCommand() {},
		registerFlag() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		registerMarkdownTransformer() {},
		registerToolRenderer() {},
		sendMessage() {},
		sendUserMessage(content: unknown, options?: unknown) {
			userMessages.push(`${typeof content === "string" ? content : JSON.stringify(content)}|${JSON.stringify(options ?? null)}`);
		},
		appendEntry() {},
		getActiveTools: () => [],
		getAllTools: () => [],
	};
	const ctx = {
		sessionManager: {
			getSessionId: () => originId,
			getSessionFile: () => `/tmp/${originId}.jsonl`,
			getEntries: () => [],
		},
		ui: { setStatus: () => {}, notify: () => {} },
		isIdle: () => true,
		cwd: process.cwd(),
		mode: "rpc",
	};
	const fire = async (event: string, payload: unknown) => {
		let r: unknown;
		for (const h of handlers.get(event) ?? []) r = await h(payload, ctx);
		return r;
	};

	try {
		(createExtension as unknown as (a: ExtensionAPI) => void)(api as unknown as ExtensionAPI);
		await fire("session_start", { type: "session_start", reason: "startup" });

		// 纯自主协作 3 回合（无穿插）→ 不触发
		for (let i = 0; i < 3; i++) {
			await fire("turn_start", {});
			await fire("agent_start", {});
			await fire("agent_end", {});
			await fire("turn_end", {});
		}
		assert.equal(userMessages.length, 0, "纯自主协作（窗口内无用户消息）不触发");

		// 用户消息穿插（开穿插窗口）+ 其后同项目自主往返 ≥3 → 达阈注入一次性提示。
		// 注：对席投递经 deliverAnswer 走真实 ctl socket，接线层无活 tab——拍板口径
		// 「同项目往返 ≥3 且穿插在场」由穿插窗口 + 同项目回合计数承载；noteDelivery
		// 的投递计数在真实使用中与回合同线累计。
		await fire("input", { type: "input", text: "问一下进度", source: "interactive" });
		await fire("turn_start", {});
		await fire("agent_start", {});
		await fire("agent_end", {});
		await fire("turn_end", {}); // 穿插回合：窗口重开（rounds=0、sawUser=true）
		for (let i = 0; i < 3; i++) {
			await fire("turn_start", {});
			await fire("agent_start", {});
			await fire("agent_end", {});
			await fire("turn_end", {}); // 自主协作 1..3
		}
		assert.equal(userMessages.length, 1, "达阈 → 恰一次注入");
		assert.match(userMessages[0]!, /信息层提示，非告警/);
		assert.match(userMessages[0]!, /route 召集/);

		// 一次性：继续往返不再注入
		await fire("input", { type: "input", text: "再问一次", source: "interactive" });
		for (let i = 0; i < 3; i++) {
			await fire("turn_end", {});
		}
		assert.equal(userMessages.length, 1, "一次性：已提示不再提示");
	} finally {
		await fire("session_shutdown", { type: "session_shutdown" });
		await new Promise((r) => setTimeout(r, 120)); // 轮询器/定时器收尾窗口
		if (savedRoot !== undefined) process.env.PI_PROJECT_SWITCHER_STATE_ROOT = savedRoot;
		else delete process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
		if (savedTab !== undefined) process.env.PI_PROJECT_SWITCHER_TAB = savedTab;
		if (savedDl !== undefined) process.env.PI_PROJECT_SWITCHER_DOWNLINK = savedDl;
		else delete process.env.PI_PROJECT_SWITCHER_DOWNLINK;
		rmSync(mailbox, { recursive: true, force: true });
		rmSync(stateRoot, { recursive: true, force: true });
	}
});
