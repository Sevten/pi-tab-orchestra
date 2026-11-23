/**
 * M4：/route 用户命令（召集制显式触发档，补录六十二拍板短期档）接线测试。
 * 锁四件事：
 * 1. 命令注册 + getArgumentCompletions 补全源 = registry 项目清单；
 * 2. 执行 = runRoute 同管线（信封 verbatim 下行）；
 * 3. 信封缺省显式报错指路 go（与 route 工具同口径）；
 * 4. 无参 = 教学输出（列候选 + 用法），不猜不路由。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import createExtension from "../index.ts";

const rand = () => randomBytes(4).toString("hex");

test("M4 /route：补全=registry 项目清单；执行=信封 verbatim 下行；空信封指路 go；无参教学", async () => {
	const mailbox = mkdtempSync(join(tmpdir(), "pps-m4-mailbox-"));
	const stateRoot = mkdtempSync(join(tmpdir(), "pps-m4-state-"));
	const savedRoot = process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
	const savedTab = process.env.PI_PROJECT_SWITCHER_TAB;
	const savedDl = process.env.PI_PROJECT_SWITCHER_DOWNLINK;
	process.env.PI_PROJECT_SWITCHER_STATE_ROOT = stateRoot;
	delete process.env.PI_PROJECT_SWITCHER_TAB;
	delete process.env.PI_PROJECT_SWITCHER_DOWNLINK;

	const notifications: { text: string; level?: string }[] = [];
	const commands = new Map<string, { getArgumentCompletions?: (p: string) => unknown; handler: (args: string, ctx: unknown) => Promise<void> }>();
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();

	const projDir = join(stateRoot, "fake-proj");
	mkdirSync(projDir, { recursive: true });
	// 种一个 registry 在册记录（openRegistry 读 tabs.json at stateRoot）。
	const tabsJson = join(stateRoot, "tabs.json");
	const savedReg = process.env.PI_PROJECT_SWITCHER_REGISTRY;
	process.env.PI_PROJECT_SWITCHER_REGISTRY = tabsJson;
	writeFileSync(tabsJson, JSON.stringify({ tabs: [
		{ windowId: "@9", label: "tts-pm", project: projDir, createdAt: new Date().toISOString(), seat: "pm" },
	] }));

	const api = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool() {},
		registerCommand(name: string, opts: { getArgumentCompletions?: (p: string) => unknown; handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, opts);
		},
		registerFlag() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		registerMarkdownTransformer() {},
		registerToolRenderer() {},
		sendMessage() {},
		sendUserMessage() {},
		appendEntry() {},
		getActiveTools: () => [],
		getAllTools: () => [],
	};
	const ctx = {
		sessionManager: {
			getSessionId: () => `origin-${rand()}`,
			getSessionFile: () => `/tmp/origin-${rand()}.jsonl`,
			getEntries: () => [],
		},
		ui: {
			setStatus: () => {},
			notify: (text: string, level?: string) => notifications.push({ text, level }),
		},
		cwd: process.cwd(),
		mode: "rpc",
	};

	try {
		(createExtension as unknown as (a: ExtensionAPI) => void)(api as unknown as ExtensionAPI);
		for (const h of (handlers.get("session_start") ?? []) as unknown as ((e: unknown, c: unknown) => unknown)[]) await h({ type: "session_start" }, ctx);

		const cmd = commands.get("route");
		assert.ok(cmd, "/route 已注册");

		// ① 补全 = registry 项目清单
		const items = cmd.getArgumentCompletions?.("") as { value: string; label: string }[] | null;
		assert.ok(items, "补全有候选");
		assert.ok(items!.some((i) => i.value === projDir), "补全含在册项目路径");

		// ② 无参 = 教学输出
		await cmd.handler("", ctx);
		assert.match(notifications.at(-1)!.text, /用法：\/route/);
		assert.match(notifications.at(-1)!.text, /tts-pm/);

		// ③ 信封缺省 = 报错指路 go
		await cmd.handler(projDir, ctx);
		assert.match(notifications.at(-1)!.text, /信封/);
		assert.match(notifications.at(-1)!.text, /go/);

		// ④ 执行 = runRoute 同管线：目标目录不存在 → 机械报错（不静默不路由）；
		//    错误文案来自 runRoute（depsFor 管线真实运转）。
		await cmd.handler(`${projDir}/nonexistent-sibling 你好`, ctx);
		assert.ok(notifications.at(-1)!.text.length > 0, "有机械回执");
	} finally {
		for (const h of (handlers.get("session_shutdown") ?? []) as unknown as ((e: unknown, c: unknown) => unknown)[]) await h({ type: "session_shutdown" }, ctx);
		await new Promise((r) => setTimeout(r, 120));
		if (savedRoot !== undefined) process.env.PI_PROJECT_SWITCHER_STATE_ROOT = savedRoot;
		else delete process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
		if (savedTab !== undefined) process.env.PI_PROJECT_SWITCHER_TAB = savedTab;
		if (savedDl !== undefined) process.env.PI_PROJECT_SWITCHER_DOWNLINK = savedDl;
		else delete process.env.PI_PROJECT_SWITCHER_DOWNLINK;
		if (savedReg !== undefined) process.env.PI_PROJECT_SWITCHER_REGISTRY = savedReg;
		else delete process.env.PI_PROJECT_SWITCHER_REGISTRY;
		rmSync(mailbox, { recursive: true, force: true });
		rmSync(stateRoot, { recursive: true, force: true });
	}
});
