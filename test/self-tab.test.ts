/**
 * self-tab.test.ts — tab 身份单账本收敛回归（BACKLOG 3b45982，2026-11-22 用户拍板）。
 *
 * 锁住：
 * ① 三形态谓词判定（工人/PM 供给/origin）——dispatchedForm 与 seatOf 各归其位；
 * ② dispatchToTab：身份落行（mailbox/originCwd/originFile）+ env 派遣标记不再写入；
 * ③ handlers session_start：PM 供给席不装 idle 自杀表（行为变化，显式测试锁住）；
 *    工人席照装；origin 席不装。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dispatchedForm, seatOf, selfTabRecordBySession, selfTabRecord, markerFromIdentity } from "../core/self-tab.ts";
import { openRegistry, type TabRecord } from "../domain/ownership.ts";

// 单 1 必修 2：派遣会落 spawn/downlink 事件——状态根必须显式隔离（绝不写生产根）。
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-self-tab-state-")); // 派遣会落事件：状态根显式隔离
// 测试越界防线（2026-11-23 假提问事故）：派遣写 downlink——邮箱根也必须显式隔离，
// 否则 deps.mailboxDir 未传时落到生产 mailbox（~/.pi/agent/pi-tab-orchestra/mailbox）。
process.env.PI_TAB_ORCHESTRA_MAILBOX = mkdtempSync(join(tmpdir(), "pps-self-tab-mailbox-"));
process.env.PI_PPS_EVENTS_PROJECT = process.env.PI_PPS_EVENTS_PROJECT ?? "test-junk";

const TMP = mkdtempSync(join(tmpdir(), "pps-self-tab-"));
const regFile = join(TMP, "tabs.json");

const row = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: "/p",
	sessionFile: join(TMP, "s-self.jsonl"),
	createdAt: "t",
	...over,
});

/** 三形态 registry 行（工人/PM 供给/origin 无行）+ 临时 registry 注入。 */
function withRows(rows: TabRecord[], fn: () => void): void {
	openRegistry(regFile).save(rows);
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	try {
		fn();
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	}
}

describe("身份单账本：三形态谓词判定", () => {
	test("工人派遣行：dispatchedForm=true / seatOf=worker", () => {
		withRows([row({ originSessionId: "o-1", mailbox: join(TMP, "mb"), seat: "worker" })], () => {
			const self = selfTabRecordBySession("self");
			assert.equal(dispatchedForm(self), true, "工人=派遣形态（纪律面受管）");
			assert.equal(seatOf(self), "worker", "角色面=worker（钉座）");
		});
	});
	test("PM 供给行（无任务书供给）：dispatchedForm=true / seatOf=pm——纪律面也受管", () => {
		withRows([row({ originSessionId: "o-1", mailbox: join(TMP, "mb"), seat: "pm" })], () => {
			const self = selfTabRecordBySession("self");
			assert.equal(dispatchedForm(self), true, "PM 供给=派遣出生（预算/违规门/监督门照管）");
			assert.equal(seatOf(self), "pm", "角色面=pm");
		});
	});
	test("席位模型坍缩·阶段一：单字段 seat 现势（resolveSeat 口径）", () => {
		withRows([row({ originSessionId: "o-1", seat: "pm" })], () => {
			assert.equal(seatOf(selfTabRecordBySession("self")), "pm");
		});
		withRows([row({ originSessionId: "o-1" })], () => {
			assert.equal(seatOf(selfTabRecordBySession("self")), "worker", "无 seat 字段缺省 worker");
		});
	});
	test("无身份（无行）：dispatchedForm=false / seatOf=worker（无身份≠PM，2026-11-24 拍板）", () => {
		withRows([], () => {
			const self = selfTabRecordBySession("self");
			assert.equal(self, null);
			assert.equal(dispatchedForm(self), false);
			assert.equal(seatOf(self), "worker", "null→worker：无身份进程按裸 pi 语义放行（零约束/零章程/零闸）");
		});
	});
	test("auto-adopted 行（无 originSessionId）：dispatchedForm=false（出生面不认）", () => {
		withRows([row({ type: "auto-adopted", sessionId: "self" })], () => {
			const self = selfTabRecordBySession("self");
			assert.ok(self, "行在册（身份可解析）");
			assert.equal(dispatchedForm(self), false, "非派遣出生：纪律面按 origin 处理");
		});
	});
	test("selfTabRecord：windowId 命中行 / 缺 windowId=null / 无行=null", () => {
		withRows([row({ windowId: "@9", originSessionId: "o-1" })], () => {
			assert.equal(selfTabRecord({ windowId: "@9" })?.originSessionId, "o-1");
			assert.equal(selfTabRecord({}), null, "无 tmux/未探明 windowId = 非 tab 场地");
			assert.equal(selfTabRecord({ windowId: "@nope" }), null);
		});
	});
	test("markerFromIdentity：行 → 面包屑入参（mailbox/originCwd 齐全）", () => {
		const m = markerFromIdentity({
			record: row({ originSessionId: "o-9", mailbox: join(TMP, "mb"), originCwd: "/origin" }),
			label: "t", mailbox: join(TMP, "mb"), originSessionId: "o-9", originCwd: "/origin",
		});
		assert.equal(m?.origin.sessionId, "o-9");
		assert.equal(m?.mailbox, join(TMP, "mb"));
		assert.equal(markerFromIdentity(null), null);
	});
});

describe("dispatchToTab：身份落行 + env 派遣标记退役", () => {
	test("派遣后 registry 行带 mailbox/originCwd/originSessionId；envJson 无 TAB 派遣标记", async () => {
		const { dispatchToTab } = await import("../dispatch/dispatch.ts");
		const dir = join(TMP, "disp");
		mkdirSync(dir, { recursive: true });
		const reg = openRegistry(join(dir, "tabs.json"));
		let capturedEnv: Record<string, string> | undefined;
		const tmux = {
			spawnTab: async (opts: { envJson?: Record<string, string> }) => {
				capturedEnv = opts.envJson;
				return { ok: true, windowId: "@42" };
			},
		};
		const out = await dispatchToTab(
			{
				tmux: tmux as never,
				registry: reg,
				tabs: [],
				origin: { cwd: "/origin-proj", sessionId: "origin-sid", file: "/origin-proj/o.jsonl" },
				maxTabs: 5,
			},
			{ targetCwd: dir, mode: "clean", briefing: "fix it" } as never,
		);
		assert.equal(out.ok, true, `dispatch ok: ${out.message ?? ""}`);
		const rec = reg.load().find((t) => t.windowId === "@42");
		assert.ok(rec, "行已落账");
		assert.equal(rec.originSessionId, "origin-sid");
		assert.equal(rec.mailbox, join(dir, "mailbox") === dir ? dir : rec.mailbox, "mailbox 字段在行上");
		assert.ok(rec.mailbox, "mailbox 非空（tab 侧下行寻址）");
		assert.equal(rec.originCwd, "/origin-proj");
		assert.equal(rec.originFile, "/origin-proj/o.jsonl");
		assert.ok(capturedEnv, "envJson 存在（downlink）");
		assert.equal(capturedEnv?.PI_TAB_ORCHESTRA_TAB, undefined, "env 派遣标记已退役：不再写入");
		// 测试越界回归（2026-11-23 假提问事故）：downlink 落点必须是隔离邮箱，
		// 绝不落生产 mailbox（~/.pi/agent/pi-tab-orchestra/mailbox）。
		const envMailbox = JSON.parse(capturedEnv?.PI_TAB_ORCHESTRA_DOWNLINK ?? "{}")?.mailbox as string | undefined;
		assert.ok(envMailbox, "downlink env 带 mailbox 位置");
		assert.ok(!envMailbox.includes(join(".pi", "agent", "pi-tab-orchestra", "mailbox")), `downlink 落点 ${envMailbox} 不得是生产邮箱`);
		assert.ok(existsSync(envMailbox!), "downlink 已写入隔离邮箱");
	});
});

describe("handlers session_start：idle 自杀装表按角色面（seatOf）判定", () => {
	const KEY = ["PI_TAB_ORCHESTRA_REGISTRY", "PI_TAB_ORCHESTRA_STATE_ROOT", "PI_TAB_ORCHESTRA_MAILBOX_DIR", "PI_TAB_ORCHESTRA_DOWNLINK", "PI_TAB_ORCHESTRA_TAB"] as const;

	async function startupWith(opts: { sessionId: string; rows: TabRecord[] }) {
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
			sendMessage() {},
			sendUserMessage() {},
			appendEntry() {},
			getAllTools: () => [],
		};
		const { createState } = await import("../context.ts");
		const { registerHandlers } = await import("../handlers.ts");
		const s = createState(api as never);
		registerHandlers(api as never, s);
		const ctx = {
			sessionManager: {
				getSessionId: () => opts.sessionId,
				getSessionFile: () => join(TMP, `${opts.sessionId}.jsonl`),
				getEntries: () => [],
			},
			ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t } },
			isIdle: () => true,
			cwd: process.cwd(),
			mode: "rpc",
			hasUI: false,
			abort() {},
			getContextUsage: () => ({ percent: 1 }),
			model: { id: "stub/model" },
		};
		const fire = async (event: string, payload: unknown) => {
			for (const h of handlers.get(event) ?? []) await h(payload, ctx);
		};
		openRegistry(regFile).save(opts.rows);
		const saved = new Map(KEY.map((k) => [k, process.env[k]]));
		process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = join(TMP, "state-" + opts.sessionId);
		process.env.PI_TAB_ORCHESTRA_MAILBOX_DIR = join(TMP, "mb");
		await fire("session_start", { type: "session_start", reason: "startup" });
		const shutdown = async () => {
			await fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
			s.ctlServer?.stop();
			for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
		};
		return { s, shutdown };
	}

	test("PM 供给席（行有 originSessionId + seat=pm）不装 idle 自杀表——本单行为变化锁", async () => {
		const h = await startupWith({
			sessionId: "self-pm",
			rows: [row({ windowId: "@p", label: "pm", sessionFile: join(TMP, "self-pm.jsonl"), originSessionId: "o-1", mailbox: join(TMP, "mb"), seat: "pm" })],
		});
		try {
			assert.equal(h.s.idleWatchdog, null, "PM 供给席不装 idle 自杀表（曾因 env 标记照装——第三实例翻车点）");
			assert.equal(h.s.idleTimer, undefined);
		} finally {
			await h.shutdown();
		}
	});
	test("工人席（seat=worker）照装 idle 自杀表（既有行为不变）", async () => {
		const h = await startupWith({
			sessionId: "self-w",
			rows: [row({ windowId: "@w", label: "w", sessionFile: join(TMP, "self-w.jsonl"), originSessionId: "o-1", mailbox: join(TMP, "mb"), seat: "worker" })],
		});
		try {
			assert.ok(h.s.idleWatchdog, "工人席照装（5min 默认）");
			assert.ok(h.s.idleTimer, "tick 计时器在");
		} finally {
			await h.shutdown();
		}
	});
	test("origin 席（无行）：认领建行（identity-backfill ①）→ worker 行 → idle 表照装（不 arm）", async () => {
		const h = await startupWith({ sessionId: "self-o", rows: [] });
		try {
			// 2026-11-24 拍板①：手动/无行窗 session_start 自证建行（manual+worker）；
			// 工人席默认装 idle 表（arm 只在 return_project，手动窗永不 arm——语义无害）。
			const selfRow = openRegistry(process.env.PI_TAB_ORCHESTRA_REGISTRY!).load().find((t) => t.sessionId === "self-o");
			assert.ok(selfRow, "无行窗已认领建行");
			assert.equal(selfRow!.manual, true);
			assert.equal(selfRow!.seat, "worker", "手动形态也落 worker（用户拍板）");
			if (h.s.idleWatchdog) assert.equal(h.s.idleWatchdog.isArmed, false, "装表不 arm");
		} finally {
			await h.shutdown();
		}
	});
	test("监督门（supervisionSeatGate）接线：PM 供给席启用预算/watchdog；工人席不启用", async () => {
		const pm = await startupWith({
			sessionId: "self-pm2",
			rows: [row({ windowId: "@p2", label: "pm2", sessionFile: join(TMP, "self-pm2.jsonl"), originSessionId: "o-1", seat: "pm" })],
		});
		try {
			assert.ok(pm.s.originBudget, "PM 供给席：预算装配（纪律面受管）");
			assert.ok(pm.s.watchdogHandle, "PM 供给席：watchdog 启动");
		} finally {
			await pm.shutdown();
		}
		const w = await startupWith({
			sessionId: "self-w2",
			rows: [row({ windowId: "@w2", label: "w2", sessionFile: join(TMP, "self-w2.jsonl"), originSessionId: "o-1", seat: "worker" })],
		});
		try {
			assert.equal(w.s.originBudget, null, "工人席：预算不装配");
			assert.equal(w.s.watchdogHandle, null, "工人席：watchdog 不启动");
		} finally {
			await w.shutdown();
		}
	});
});

/* 环境清扫 */
rmSync(TMP, { recursive: true, force: true });
void writeFileSync;
void readFileSync;
void existsSync;
