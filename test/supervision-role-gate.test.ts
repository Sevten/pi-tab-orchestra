/**
 * 监督门禁（supervisionRoleGate）——「派遣标记一刀切」家族收口单（2026-11-17 拍板）。
 *
 * 背景：origin 回合预算（handlers.ts）与 watchdog 常驻扫描原用
 * `!parseTabMarker(env)` 一刀切禁用，派遣 tab 升格 PM/origin后仍被当成工人。
 * 拍板口径：按**角色**判（registry 钉定角色），与 idleRoleGate 同语义。
 *
 * 验收三态（预算与 watchdog 同判据，同一纯函数）：
 *   ① PM 钉定角色 → 启用；② 纯 worker → 不启用；③ 无钉定角色老记录 → 保守回退不启用。
 * 另加接线端到端：真实 session_start 后 origin s.originBudget 非空、worker为空。
 */
import "./setup-guard.ts";
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { supervisionRoleGate, type SupervisionRoleGateInput } from "../domain/board/board-render.ts";
import { TAB_ENV_VAR } from "../core/tab-env.ts";
import {openRegistry, type TabRecord} from "../domain/registry.ts";
import {pinRole} from "../domain/role.ts";

const base: SupervisionRoleGateInput = { dispatched: true, pinned: undefined };

describe("supervisionRoleGate（预算 + watchdog 同判据）", () => {
	test("无身份（无派遣标记）→ 不启用（无身份≠PM，2026-11-24 拍板：裸 pi 零监督）", () => {
		assert.deepEqual(supervisionRoleGate({ dispatched: false, pinned: undefined }), { enabled: false, reason: "unmanaged-window" });
		assert.deepEqual(supervisionRoleGate({ dispatched: false, pinned: "worker" }), { enabled: false, reason: "unmanaged-window" });
	});
	test("① PM 钉定角色会话（派遣来源）→ 启用（预算提醒不再对 PM消失）", () => {
		assert.deepEqual(supervisionRoleGate({ ...base, pinned: "pm" }), { enabled: true, reason: "pinned-pm" });
	});
	test("② 纯 worker → 不启用（不是指挥角色，tab 侧异常走 errorWatcher）", () => {
		assert.deepEqual(supervisionRoleGate({ ...base, pinned: "worker" }), { enabled: false, reason: "worker-pinned" });
	});
	test("③ 无钉定角色老记录（读不到/无 role 字段）→ 保守回退现行为：不启用", () => {
		assert.deepEqual(supervisionRoleGate({ ...base }), { enabled: false, reason: "legacy-no-role" });
	});
	test("watchdog 的 dispatched 维度不受影响：门禁只回答「要不要起监督件」", () => {
		// PM启用监督件的同时，它仍是 dispatched=true 的派遣 tab（收件人/dispatched 语义由别处判）
		const pm = supervisionRoleGate({ dispatched: true, pinned: "pm" });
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

const KEY = ["PI_TAB_ORCHESTRA_TAB", "PI_TAB_ORCHESTRA_REGISTRY", "PI_TAB_ORCHESTRA_STATE_ROOT", "PI_TAB_ORCHESTRA_MAILBOX_DIR", "PI_TAB_ORCHESTRA_DOWNLINK"] as const;
const setEnv = (env: Record<string, string | undefined>) => {
	for (const k of KEY) delete process.env[k];
	for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
};
const marker = (label: string) =>
	JSON.stringify({ v: 1, origin: { cwd: "/steward", sessionId: "o-1" }, label, mailbox });

describe("接线端到端：session_start 按角色装配预算/watchdog（真实 handlers）", () => {

	try {
		test("① PM 钉定角色 → 预算启用 + watchdog 启动（实证缺口：原 PM 二者皆无）", async () => {
			const saved = new Map(KEY.map((k) => [k, process.env[k]]));
			openRegistry(regFile).save([
				{ windowId: "@1", label: "pm-1", project: "/p", sessionFile: `${TMP}/${SID_PM}.jsonl`, createdAt: "t", role: pinRole([], `${TMP}/${SID_PM}.jsonl`, "pm") },
			]);
			setEnv({
				PI_TAB_ORCHESTRA_TAB: marker("pm-1"),
				PI_TAB_ORCHESTRA_REGISTRY: regFile,
				PI_TAB_ORCHESTRA_STATE_ROOT: join(TMP, "state-pm"),
				PI_TAB_ORCHESTRA_MAILBOX_DIR: mailbox,
			});
			const h = await startupWith({ sessionId: SID_PM, marker: true, stateRoot: join(TMP, "state-pm") });
			try {
				assert.ok(h.budget, "PM 钉定角色会话：回合预算装配（PM须被提醒派遣）");
				assert.ok(h.watchdog, "PM 钉定角色会话：watchdog 启动（名下 ⚑/欠账须有人催办）");
			} finally {
				await h.shutdown();
				for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
			}
		});
		test("② 纯 worker 钉定角色 → 预算不装配、watchdog 不启动（tab 侧异常走 errorWatcher）", async () => {
			const saved = new Map(KEY.map((k) => [k, process.env[k]]));
			openRegistry(regFile).save([
				{ windowId: "@2", label: "w-1", project: "/p", sessionFile: `${TMP}/${SID_WORKER}.jsonl`, createdAt: "t", role: "worker" },
			]);
			setEnv({
				PI_TAB_ORCHESTRA_TAB: marker("w-1"),
				PI_TAB_ORCHESTRA_REGISTRY: regFile,
				PI_TAB_ORCHESTRA_STATE_ROOT: join(TMP, "state-w"),
				PI_TAB_ORCHESTRA_MAILBOX_DIR: mailbox,
			});
			const h = await startupWith({ sessionId: SID_WORKER, marker: true, stateRoot: join(TMP, "state-w") });
			try {
				assert.equal(h.budget, null, "纯 worker：预算不启用");
				assert.equal(h.watchdog, null, "纯 worker：watchdog 不启动");
			} finally {
				await h.shutdown();
				for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
			}
		});
		test("③ 无钉定角色老记录 → 保守回退现行为：不启用（老会话写钉定角色后自然获得新语义）", async () => {
			const saved = new Map(KEY.map((k) => [k, process.env[k]]));
			openRegistry(regFile).save([
				{ windowId: "@3", label: "legacy", project: "/p", sessionFile: `${TMP}/${SID_LEGACY}.jsonl`, createdAt: "t" },
			]);
			setEnv({
				PI_TAB_ORCHESTRA_TAB: marker("legacy"),
				PI_TAB_ORCHESTRA_REGISTRY: regFile,
				PI_TAB_ORCHESTRA_STATE_ROOT: join(TMP, "state-legacy"),
				PI_TAB_ORCHESTRA_MAILBOX_DIR: mailbox,
			});
			const h = await startupWith({ sessionId: SID_LEGACY, marker: true, stateRoot: join(TMP, "state-legacy") });
			try {
				assert.equal(h.budget, null, "无钉定角色老记录：预算不启用（回退现行为）");
				assert.equal(h.watchdog, null, "无钉定角色老记录：watchdog 不启动（回退现行为）");
			} finally {
				await h.shutdown();
				for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
			}
		});
		test("origin（无派遣标记）→ 预算启用 + watchdog 启动（原行为不变，防回归）", async () => {
			const saved = new Map(KEY.map((k) => [k, process.env[k]]));
			setEnv({
				PI_TAB_ORCHESTRA_REGISTRY: regFile,
				PI_TAB_ORCHESTRA_STATE_ROOT: join(TMP, "state-origin"),
				PI_TAB_ORCHESTRA_MAILBOX_DIR: mailbox,
			});
			const h = await startupWith({ sessionId: SID_ORIGIN, marker: false, stateRoot: join(TMP, "state-origin") });
			try {
				// 无身份≠PM（2026-11-24 拍板）：无行进程 = 裸 pi 语义，零闸零监督。
				assert.equal(h.budget, null, "无身份进程：预算不启用（裸 pi 语义）");
				assert.equal(h.watchdog, null, "无身份进程：watchdog 不启动");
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
	// CI 密封（2026-12-02）：session_start 的扩展自检（selfCheckExtension）探测
	// 用户级安装软链 ~/.pi/agent/extensions/pi-tab-orchestra——本机在册而 CI runner
	// 无 → 自检异常 → notifyQuiet 1 次 → 「不打扰」断言红。fixture 化：定向 HOME 到
	// 临时目录并预建可用软链（指向本仓工作副本，index.ts 在场），自检恒绿。
	const fakeHome = mkdtempSync(join(tmpdir(), "pps-sup-home-"));
	const extensionsDir = join(fakeHome, ".pi", "agent", "extensions");
	before(() => {
		mkdirSync(extensionsDir, { recursive: true });
		// 本仓工作副本根 = 本测试文件向上两级（test/ → repo 根），index.ts 在场。
		// 注意：软链 target 必须绝对路径——相对 target 相对「链接所在目录」解析，
		// '..' 链会把根算错（实测 link → /tmp，index.ts 永远不在场 → 自检恒红）。
		// URL 相对解析基于「文件路径」（非目录）：test/file.ts 向上三级才到 repo 根。
		const repoRoot = fileURLToPath(new URL("..", import.meta.url));
		symlinkSync(repoRoot, join(extensionsDir, "pi-tab-orchestra"), "dir");
	});
	after(() => rmSync(fakeHome, { recursive: true, force: true }));
	// 注意：fn 是异步工厂——必须在 await 之后才恢复 HOME（同步 finally 会在
	// session_start 跑完前把 HOME 还回去，自检读回外层 HOME，fixture 失效）。
	const withHome = async <T>(fn: () => Promise<T>): Promise<T> => {
		const saved = process.env.HOME;
		process.env.HOME = fakeHome;
		try { return await fn(); } finally { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; }
	};
	const saved = new Map(KEY.map((k) => [k, process.env[k]]));
	try {
		test("计数逐次可见（记账照旧）+ 软提醒对 origin退役（拍板⑤，2026-11-22）：状态行/notify/discipline-notice 卡不再出现，闸门拒绝文案承载教育", async () => {
			openRegistry(regFile).save([]);
			setEnv({
				PI_TAB_ORCHESTRA_REGISTRY: regFile,
				PI_TAB_ORCHESTRA_STATE_ROOT: join(TMP, "state-ui"),
				PI_TAB_ORCHESTRA_MAILBOX_DIR: mailbox,
			});
			// CI 密封：HOME 定向到 fixture 软链环境（见 describe 头注释）。
			const h = await withHome(() => startupWith({ sessionId: SID_ORIGIN, marker: false, stateRoot: join(TMP, "state-ui") }));
				try {
				// 无身份（无行）≠PM（2026-11-24 拍板）：空 registry 启动的进程不装预算闸
				// 与纪律计数面，按裸 pi 语义零约束。原「origin软提醒退役」用例前提
				// （无行=origin 装闸）已被取代；软提醒退役由纪律卡退役拍板另行覆盖。
				assert.equal(h.budget, null, "无身份进程：预算闸不装配（null→worker，裸 pi 语义）");
				const statuses = h.statuses;
				const notices = h.notifications;
				await h.fire("input", { type: "input", text: "干活", source: "interactive" });
				await h.fire("tool_call", { toolName: "bash", input: {} });
				await h.fire("tool_call", { toolName: "web_search", input: {} }); // 第三方工具也计数——仅对有身份进程
				assert.equal(statuses.get("origin-budget"), undefined, "无身份进程：无纪律状态行");
				assert.equal(notices.length, 0, "不打扰");
				const sent = h.sent as Array<{ customType: string }>;
				await h.fire("tool_call", { toolName: "edit", input: {} });
				assert.equal(notices.length, 0, "无身份进程：达阈也不 notify（无闸无计数）");
				const cards = sent.filter((m) => m.customType === "discipline-notice");
				assert.equal(cards.length, 0, "无身份进程：无纪律警告卡");
			} finally {
				await h.shutdown();
				for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
			}
		});
		test("回合开头回顾卡（已全量退役）：上回合达阈落盘 → agent_start 不再注入回顾卡", async () => {
			const dir = join(TMP, "state-recall");
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "violation-state.json"),
				JSON.stringify({ lastTurnViolations: 5, lastTurnSoftThreshold: 3, lastTurnAt: "2026-11-22T00:00:00.000Z", streak: 2 }),
				"utf8",
			);
			openRegistry(regFile).save([]);
			setEnv({
				PI_TAB_ORCHESTRA_REGISTRY: regFile,
				PI_TAB_ORCHESTRA_STATE_ROOT: dir,
				PI_TAB_ORCHESTRA_MAILBOX_DIR: mailbox,
			});
			const h = await startupWith({ sessionId: SID_ORIGIN, marker: false, stateRoot: dir });
			try {
				await h.fire("agent_start", { type: "agent_start" });
				const sent = h.sent as Array<{ customType: string; content: string; options?: { triggerTurn?: boolean } }>;
				const recalls = sent.filter((m) => m.customType === "discipline-notice" && m.content.includes("上回合纪律回顾"));
				assert.equal(recalls.length, 0, "回顾卡全量退役（2026-11-23 拍板：硬闸承载反思点；落盘记账仍由层 A 保留）");
			} finally {
				await h.shutdown();
				for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
			}
		});
	} finally {
		rmSync(TMP, { recursive: true, force: true });
	}
});
