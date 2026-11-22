/**
 * 监督席门禁（supervisionSeatGate）——「派遣标记一刀切」家族收口单（2026-11-17 拍板）。
 *
 * 背景：origin 回合预算（handlers.ts）与 watchdog 常驻扫描原用
 * `!parseTabMarker(env)` 一刀切禁用，派遣 tab 升格 PM/origin 席后仍被当成工人。
 * 拍板口径：按**席位**判（registry 钉座），与 idleSeatGate 同语义。
 *
 * 验收三态（预算与 watchdog 同判据，同一纯函数）：
 *   ① PM 钉座席 → 启用；② 纯 worker 席 → 不启用；③ 无钉座老记录 → 保守回退不启用。
 * 另加接线端到端：真实 session_start 后 origin 席 s.originBudget 非空、worker 席为空。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { supervisionSeatGate, type SupervisionSeatGateInput } from "../domain/board-core.ts";
import { TAB_ENV_VAR } from "../core/tab-env.ts";
import { openRegistry, pinSeat, type TabRecord } from "../domain/ownership.ts";

const base: SupervisionSeatGateInput = { dispatched: true, pinned: undefined };

describe("supervisionSeatGate（预算 + watchdog 同判据）", () => {
	test("origin 席（无派遣标记）→ 启用", () => {
		assert.deepEqual(supervisionSeatGate({ dispatched: false, pinned: undefined }), { enabled: true, reason: "origin" });
		// origin 即使 registry 里意外有钉座也恒启用（无派遣标记即指挥席）
		assert.deepEqual(supervisionSeatGate({ dispatched: false, pinned: "worker" }), { enabled: true, reason: "origin" });
	});
	test("① PM 钉座席（派遣来源）→ 启用（预算提醒不再对 PM 席消失）", () => {
		assert.deepEqual(supervisionSeatGate({ ...base, pinned: "pm" }), { enabled: true, reason: "pinned-pm" });
	});
	test("② 纯 worker 席 → 不启用（受 toolPolicy 约束，tab 侧异常走 errorWatcher）", () => {
		assert.deepEqual(supervisionSeatGate({ ...base, pinned: "worker" }), { enabled: false, reason: "worker-pinned" });
	});
	test("③ 无钉座老记录（读不到/无 seat 字段）→ 保守回退现行为：不启用", () => {
		assert.deepEqual(supervisionSeatGate({ ...base }), { enabled: false, reason: "legacy-no-seat" });
	});
	test("watchdog 的 dispatched 维度不受影响：门禁只回答「要不要起监督件」", () => {
		// PM 席启用监督件的同时，它仍是 dispatched=true 的派遣 tab（收件人/dispatched 语义由别处判）
		const pm = supervisionSeatGate({ dispatched: true, pinned: "pm" });
		assert.equal(pm.enabled, true);
		// 纯函数无副作用、无 dispatched 改写能力（形状只有 enabled/reason）
		assert.deepEqual(Object.keys(pm).sort(), ["enabled", "reason"]);
	});
});

/* --------------------- 接线端到端（真实 session_start） --------------------- */

const TMP = mkdtempSync(join(tmpdir(), "supervision-gate-"));
const regFile = join(TMP, "tabs.json");
const mailbox = join(TMP, "mailbox");
mkdirSync(mailbox, { recursive: true });
const SID_PM = "11111111-2222-3333-4444-555555555555";
const SID_WORKER = "66666666-7777-8888-9999-aaaaaaaaaaaa";
const SID_LEGACY = "01a1e560-3e9f-7454-b8d2-8c5ce27d6e51";
const SID_ORIGIN = "origin-0";

/** 真实装配：createState + registerHandlers（其余注册面不需要，本单只考 handlers 的 session_start 装配）。 */
async function startupWith(opts: { sessionId: string; marker: boolean; stateRoot: string }) {
	const sent: Array<{ customType: string; content: string; details?: unknown; options?: { triggerTurn?: boolean } }> = [];
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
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
		sendMessage(message: { customType: string; content: string; details?: unknown }, options?: { triggerTurn?: boolean }) {
			sent.push({ customType: message.customType, content: message.content, details: (message.details ?? undefined) as never, options });
		},
		sendUserMessage() {},
		appendEntry() {},
		getAllTools: () => [],
	};
	const { createState } = await import("../context.ts");
	const { registerHandlers } = await import("../handlers.ts");
	const s = createState(api as never);
	registerHandlers(api as never, s);
	const statuses = new Map<string, string | undefined>();
	const notifications: string[] = [];
	const ctx = {
		sessionManager: {
			getSessionId: () => opts.sessionId,
			getSessionFile: () => `${TMP}/${opts.sessionId}.jsonl`,
			getEntries: () => [],
		},
		ui: {
			setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
			notify: (m: string) => notifications.push(m),
			theme: { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t },
		},
		isIdle: () => true,
		cwd: process.cwd(),
		mode: "rpc",
		hasUI: false,
		abort() {},
		getContextUsage: () => ({ percent: 1 }),
		model: { id: "stub/model" },
		get modelRegistry() {
			return { getAll: () => [] };
		},
	};
	// 多 handler 语义同 pi：后者覆盖前者（input 搭便车恒返回 undefined、tool_result 只有预算处理器有返回值）
	const fire = async (event: string, payload: unknown) => {
		let out: unknown;
		for (const h of handlers.get(event) ?? []) {
			const r = await h(payload, ctx);
			if (r !== undefined) out = r;
		}
		return out;
	};
	await fire("session_start", { type: "session_start", reason: "startup" });
	const snap = { budget: s.originBudget, watchdog: s.watchdogHandle, s, sent, statuses, notifications, fire };
	const shutdown = async () => {
		await fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
		s.ctlServer?.stop();
	};
	return { ...snap, shutdown };
}

const KEY = ["PI_PROJECT_SWITCHER_TAB", "PI_PROJECT_SWITCHER_REGISTRY", "PI_PROJECT_SWITCHER_STATE_ROOT", "PI_PROJECT_SWITCHER_MAILBOX_DIR", "PI_PROJECT_SWITCHER_DOWNLINK"] as const;
const setEnv = (env: Record<string, string | undefined>) => {
	for (const k of KEY) delete process.env[k];
	for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
};
const marker = (label: string) =>
	JSON.stringify({ v: 1, origin: { cwd: "/steward", sessionId: "o-1" }, label, mailbox });

describe("接线端到端：session_start 按席位装配预算/watchdog（真实 handlers）", () => {

	try {
		test("① PM 钉座席 → 预算启用 + watchdog 启动（实证缺口：原 PM 席二者皆无）", async () => {
			const saved = new Map(KEY.map((k) => [k, process.env[k]]));
			openRegistry(regFile).save([
				{ windowId: "@1", label: "pm-1", project: "/p", sessionFile: `${TMP}/${SID_PM}.jsonl`, createdAt: "t", seat: pinSeat([], `${TMP}/${SID_PM}.jsonl`, "pm") },
			]);
			setEnv({
				PI_PROJECT_SWITCHER_TAB: marker("pm-1"),
				PI_PROJECT_SWITCHER_REGISTRY: regFile,
				PI_PROJECT_SWITCHER_STATE_ROOT: join(TMP, "state-pm"),
				PI_PROJECT_SWITCHER_MAILBOX_DIR: mailbox,
			});
			const h = await startupWith({ sessionId: SID_PM, marker: true, stateRoot: join(TMP, "state-pm") });
			try {
				assert.ok(h.budget, "PM 钉座席：回合预算装配（PM 席须被提醒派遣）");
				assert.ok(h.watchdog, "PM 钉座席：watchdog 启动（名下 ⚑/欠账须有人催办）");
			} finally {
				await h.shutdown();
				for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
			}
		});
		test("② 纯 worker 钉座席 → 预算不装配、watchdog 不启动（tab 侧异常走 errorWatcher）", async () => {
			const saved = new Map(KEY.map((k) => [k, process.env[k]]));
			openRegistry(regFile).save([
				{ windowId: "@2", label: "w-1", project: "/p", sessionFile: `${TMP}/${SID_WORKER}.jsonl`, createdAt: "t", seat: "worker" },
			]);
			setEnv({
				PI_PROJECT_SWITCHER_TAB: marker("w-1"),
				PI_PROJECT_SWITCHER_REGISTRY: regFile,
				PI_PROJECT_SWITCHER_STATE_ROOT: join(TMP, "state-w"),
				PI_PROJECT_SWITCHER_MAILBOX_DIR: mailbox,
			});
			const h = await startupWith({ sessionId: SID_WORKER, marker: true, stateRoot: join(TMP, "state-w") });
			try {
				assert.equal(h.budget, null, "纯 worker 席：预算不启用");
				assert.equal(h.watchdog, null, "纯 worker 席：watchdog 不启动");
			} finally {
				await h.shutdown();
				for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
			}
		});
		test("③ 无钉座老记录 → 保守回退现行为：不启用（老会话写钉座后自然获得新语义）", async () => {
			const saved = new Map(KEY.map((k) => [k, process.env[k]]));
			openRegistry(regFile).save([
				{ windowId: "@3", label: "legacy", project: "/p", sessionFile: `${TMP}/${SID_LEGACY}.jsonl`, createdAt: "t" },
			]);
			setEnv({
				PI_PROJECT_SWITCHER_TAB: marker("legacy"),
				PI_PROJECT_SWITCHER_REGISTRY: regFile,
				PI_PROJECT_SWITCHER_STATE_ROOT: join(TMP, "state-legacy"),
				PI_PROJECT_SWITCHER_MAILBOX_DIR: mailbox,
			});
			const h = await startupWith({ sessionId: SID_LEGACY, marker: true, stateRoot: join(TMP, "state-legacy") });
			try {
				assert.equal(h.budget, null, "无钉座老记录：预算不启用（回退现行为）");
				assert.equal(h.watchdog, null, "无钉座老记录：watchdog 不启动（回退现行为）");
			} finally {
				await h.shutdown();
				for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
			}
		});
		test("origin 席（无派遣标记）→ 预算启用 + watchdog 启动（原行为不变，防回归）", async () => {
			const saved = new Map(KEY.map((k) => [k, process.env[k]]));
			setEnv({
				PI_PROJECT_SWITCHER_REGISTRY: regFile,
				PI_PROJECT_SWITCHER_STATE_ROOT: join(TMP, "state-origin"),
				PI_PROJECT_SWITCHER_MAILBOX_DIR: mailbox,
			});
			const h = await startupWith({ sessionId: SID_ORIGIN, marker: false, stateRoot: join(TMP, "state-origin") });
			try {
				assert.ok(h.budget, "origin 席：预算启用");
				assert.ok(h.watchdog, "origin 席：watchdog 启动");
			} finally {
				await h.shutdown();
				for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
			}
		});
	} finally {
		rmSync(TMP, { recursive: true, force: true });
	}
});

/* -------------- ⑤ 软提醒用户可见形态（接线层：setStatus + notify） -------------- */

describe("⑤ 纪律提醒用户可见：tool_call 计数驱动状态栏纪律行并在达阈时 notify + 独立系统卡", () => {
	const saved = new Map(KEY.map((k) => [k, process.env[k]]));
	try {
		test("计数逐次可见：状态栏「纪律 1/3」→「2/3」；第三次「3/3 ⚠」+ notify + discipline-notice 卡；tool_result 纯净", async () => {
			openRegistry(regFile).save([]);
			setEnv({
				PI_PROJECT_SWITCHER_REGISTRY: regFile,
				PI_PROJECT_SWITCHER_STATE_ROOT: join(TMP, "state-ui"),
				PI_PROJECT_SWITCHER_MAILBOX_DIR: mailbox,
			});
			const h = await startupWith({ sessionId: SID_ORIGIN, marker: false, stateRoot: join(TMP, "state-ui") });
			try {
				assert.ok(h.budget, "origin 席预算装配");
				const statuses = h.statuses;
				const notices = h.notifications;
				await h.fire("input", { type: "input", text: "干活", source: "interactive" });
				assert.equal(statuses.get("origin-budget"), undefined, "新回合：纪律行归零不占位");
				await h.fire("tool_call", { toolName: "bash", input: {} });
				assert.equal(statuses.get("origin-budget"), "纪律 1/3", "第 1 次计数即用户可见（通道改造 2026-11-22：改纪律口径）");
				await h.fire("tool_call", { toolName: "web_search", input: {} }); // 第三方工具也计数
				assert.equal(statuses.get("origin-budget"), "纪律 2/3");
				assert.equal(notices.length, 0, "未达阈不打扰");
				const sent = h.sent as Array<{ customType: string; content: string; options?: { triggerTurn?: boolean } }>;
				const noticesBefore = sent.filter((m) => m.customType === "discipline-notice").length;
				await h.fire("tool_call", { toolName: "edit", input: {} });
				assert.equal(statuses.get("origin-budget"), "纪律 3/3 ⚠", "达阈状态行带标记");
				assert.equal(notices.length, 1, "达阈 notify 一次（用户能看见我被提醒过）");
				assert.ok(notices[0].includes("tab_spawn"), "通知文案与模型侧提醒同源");
				assert.ok(notices[0].includes("纪律提醒") && !notices[0].includes("预算"), "notify 去黑话");
				// 独立系统卡（通道改造拍板①）：达阈那一次注入 discipline-notice 卡，不触新回合
				const cards = sent.filter((m) => m.customType === "discipline-notice");
				assert.equal(cards.length, noticesBefore + 1, "达阈注入一张纪律警告卡");
				assert.match(cards.at(-1)!.content, /系统纪律警告/);
				assert.ok(!cards.at(-1)!.content.includes("预算") && !cards.at(-1)!.content.includes("长动作"), "卡文禁词");
				assert.equal(cards.at(-1)!.options?.triggerTurn, false, "零新回合");
				// 未达阈/豁免工具不刷新预算行：豁免工具本身不计数
				await h.fire("tool_call", { toolName: "read", input: {} });
				await h.fire("tool_call", { toolName: "tab_spawn", input: {} });
				assert.equal(h.budget.count, 3, "read/tab_spawn 豁免：计数不变");
				// 工具结果纯净（通道改造拍板①）：tool_result 钩子不再改写结果
				const res = (await h.fire("tool_result", { toolName: "edit", content: [{ type: "text", text: "ok" }] })) as
					| { content?: Array<{ text?: string }> }
					| undefined;
				assert.ok(res === undefined || res?.content?.every((c) => c.text === "ok"), "tool_result 不再被追加提醒");
			} finally {
				await h.shutdown();
				for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
			}
		});
		test("回合开头回顾卡（通道改造拍板②）：上回合达阈落盘 → agent_start 注入上回合纪律回顾卡", async () => {
			const dir = join(TMP, "state-recall");
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "violation-state.json"),
				JSON.stringify({ lastTurnViolations: 5, lastTurnSoftThreshold: 3, lastTurnAt: "2026-11-22T00:00:00.000Z", streak: 2 }),
				"utf8",
			);
			openRegistry(regFile).save([]);
			setEnv({
				PI_PROJECT_SWITCHER_REGISTRY: regFile,
				PI_PROJECT_SWITCHER_STATE_ROOT: dir,
				PI_PROJECT_SWITCHER_MAILBOX_DIR: mailbox,
			});
			const h = await startupWith({ sessionId: SID_ORIGIN, marker: false, stateRoot: dir });
			try {
				await h.fire("agent_start", { type: "agent_start" });
				const sent = h.sent as Array<{ customType: string; content: string; options?: { triggerTurn?: boolean } }>;
				const recalls = sent.filter((m) => m.customType === "discipline-notice" && m.content.includes("上回合纪律回顾"));
				assert.equal(recalls.length, 1, "agent_start 注入一张回顾卡");
				assert.match(recalls[0]!.content, /连续执行了 5 次操作没有派遣/);
				assert.ok(!recalls[0]!.content.includes("预算") && !recalls[0]!.content.includes("长动作"), "回顾卡禁词");
				assert.equal(recalls[0]!.options?.triggerTurn, false, "零新回合");
			} finally {
				await h.shutdown();
				for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
			}
		});
	} finally {
		rmSync(TMP, { recursive: true, force: true });
	}
});
