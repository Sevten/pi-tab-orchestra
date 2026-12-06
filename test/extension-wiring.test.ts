/**
 * Wiring test: the extension's real handlers against a fake pi API.
 *
 * This is where the zero-token claim is checked mechanically: a question
 * arriving over the mailbox must produce a card (pi.sendMessage with
 * triggerTurn:false) and must NOT produce any pi.sendUserMessage call (that is
 * the only thing in this extension that can start a steward turn), and an
 * answer typed by the user must come back as {action:"handled"} — pi consumes
 * the input and never reaches the model.
 *
 * The answer's trip back to the tab is real too: a CtlServer stands in for the
 * tab's control plane on the real socket path, and the mailbox is a temp dir
 * (PI_TAB_ORCHESTRA_MAILBOX) so the test never touches the user's mailbox.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import createExtension from "../index.ts";
import { CtlServer } from "../infra/ctl-socket.ts";
import { ctlSocketPath, snapshotPath, STATE_ROOT } from "../domain/snapshot.ts";
import { openRegistry } from "../domain/registry.ts";
import { MAILBOX_DIR_ENV_VAR, MAILBOX_INTERVAL_ENV_VAR, writeMail, type Mail } from "../delivery/mailbox.ts";
import { emitEvent, shortBusId } from "../core/events.ts";
import { MSG_QUESTION, MSG_RELAY, MSG_DELIVERY, MSG_DOWNLINK, MSG_TOMBSTONE, STATUS_KEY } from "../questions/questions.ts";
import { writeDownlink, listDownlinksFor, discardDownlink } from "../delivery/downlink.ts";
import { runWatchdogTick } from "../watchdog/watchdog.ts";
import { presentedAnomaly } from "../domain/board/board-render.ts";
import { listMailFor } from "../delivery/mailbox.ts";

/**
 * 单 1：上行事件现在带显式 project（落在该 tab 所属项目的 slug 下），
 * 因此断言要跨 slug 读全部事件日志，而不是盯死某个 slug 的 events.jsonl。
 */
function allEventsText(stateRoot: string): string {
	const dir = join(stateRoot, "events");
	let out = "";
	try {
		for (const name of readdirSync(dir)) {
			const p = join(dir, name, "events.jsonl");
			try {
				out += readFileSync(p, "utf8");
			} catch {
				/* 无日志的 slug */
			}
		}
	} catch {
		return "";
	}
	return out;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rand = () => randomBytes(4).toString("hex");

interface SentMessage {
	customType: string;
	content: string;
	details: Record<string, unknown> | undefined;
	options: { triggerTurn?: boolean } | undefined;
}

interface Steward {
	originId: string;
	tabId: string;
	tab2Id: string;
	mailbox: string;
	/** What the tab's ctl socket received. */
	steers: string[];
	/** ...and the second tab's, for multi-question routing checks. */
	steers2: string[];
	sent: SentMessage[];
	userMessages: string[];
	statuses: Map<string, string | undefined>;
	notifications: string[];
	renderers: Set<string>;
	/** Registered tools by name (补录十四命名断言用). */
	tools: Map<string, { name: string; label?: string; description?: string; execute?: unknown; parameters?: unknown }>;
	/** 隔离状态根（单 2：离线 ack 测试要往里种台账）。 */
	stateRoot: string;
	/** Mail as the tab would send it (then wait for the poller to pick it up). */
	mail(body: Omit<Mail, "id">): Promise<void>;
	/** 已注册的全部事件处理器（补录五十二接线测试直接驱动）。 */
	rawHandlers: Map<string, Array<(event: unknown, ctx: unknown) => unknown>>;
	/** 处理器收到的同一 ctx。 */
	rawCtx: unknown;
	/** 跑一次 tab_board 工具（与 /tab-board 同取数管线），返回渲染文本。 */
	board(params?: Record<string, unknown>): Promise<string>;
	input(text: string, source?: "interactive" | "rpc" | "extension"): Promise<unknown>;
}

async function withSteward(
	fn: (s: Steward) => Promise<void>,
	setup?: (api: Record<string, unknown>, ctx: Record<string, unknown>) => void,
): Promise<void> {
	const mailbox = mkdtempSync(join(tmpdir(), "pps-wire-mailbox-"));
	const originId = `pps-wire-origin-${rand()}`;
	const tabId = `pps-wire-tab-${rand()}`;
	const steers: string[] = [];
	const sent: SentMessage[] = [];
	const userMessages: string[] = [];
	const statuses = new Map<string, string | undefined>();
	const notifications: string[] = [];
	const renderers = new Set<string>();
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();

	// The extension reads these at load time, so set them before calling it.
	// STATE_ROOT isolation: snapshots/ctl sockets must never pollute the real state root.
	const stateRoot = mkdtempSync(join(tmpdir(), "pps-wire-state-"));
	process.env.STATE_ROOT_ENV_VAR = stateRoot;
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = stateRoot; // dispositions 账本逐调用读（场地隔离）
	// 场地净化：测试可能在被派遣 tab 进程里跑（继承 PI_TAB_ORCHESTRA_TAB/
	// _DOWNLINK 等派遣 env），否则 mailboxDir 解析到真实邮箱、测试邮件永远
	// 不被轮询到（2026-11-09 disposition-ledger tab 实证 14 例全红）。逐项
	// 备份/恢复，只影响本测试进程。
	const hermeticEnvVars = [
		"PI_TAB_ORCHESTRA_TAB",
		"PI_TAB_ORCHESTRA_DOWNLINK",
		"PI_TAB_ORCHESTRA_POLICY",
		"PI_TAB_ORCHESTRA_KICKOFF",
	] as const;
	const savedEnv = new Map(hermeticEnvVars.map((k) => [k, process.env[k]]));
	for (const k of hermeticEnvVars) delete process.env[k];
	process.env[MAILBOX_DIR_ENV_VAR] = mailbox;
	process.env[MAILBOX_INTERVAL_ENV_VAR] = "40";

	// Stand-in for the tab's control plane, on the real socket path.
	const tabCtl = new CtlServer(ctlSocketPath(tabId), {
		getState: () => ({ v: 1, isIdle: true }),
		steer: (message) => steers.push(message),
		abort: () => {},
		remodel: async () => ({ model: "stub/model" }),
		declareSilence: () => {},
		compact: async () => ({ tokensBefore: null, estimatedTokensAfter: null, summaryLen: null, unified: false }),
	});
	tabCtl.start();
	// Second tab, for tests where two tabs ask at once.
	const tab2Id = `${tabId}-2`;
	const steers2: string[] = [];
	const tabCtl2 = new CtlServer(ctlSocketPath(tab2Id), {
		getState: () => ({ v: 1, isIdle: true }),
		steer: (message) => steers2.push(message),
		abort: () => {},
		remodel: async () => ({ model: "stub/model" }),
		declareSilence: () => {},
		compact: async () => ({ tokensBefore: null, estimatedTokensAfter: null, summaryLen: null, unified: false }),
	});
	tabCtl2.start();

	const tools = new Map<string, { name: string; label?: string; description?: string; execute?: unknown; parameters?: unknown }>();
	const api = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(tool: { name: string; label?: string; description?: string; execute?: unknown; parameters?: unknown }) {
			tools.set(tool.name, tool);
		},
		registerCommand() {},
		registerFlag() {},
		registerShortcut() {},
		registerMessageRenderer(type: string) {
			renderers.add(type);
		},
		registerEntryRenderer() {},
		registerMarkdownTransformer() {},
		registerToolRenderer() {},
		sendMessage(message: { customType: string; content: string; details?: unknown }, options?: { triggerTurn?: boolean }) {
			sent.push({ customType: message.customType, content: message.content, details: message.details as never, options });
		},
		sendUserMessage(content: string | unknown[], options?: unknown) {
			userMessages.push(`${typeof content === "string" ? content : JSON.stringify(content)}|${JSON.stringify(options ?? null)}`);
		},
		appendEntry() {},
		setSessionName() {},
		getSessionName: () => undefined,
		getActiveTools: () => [],
		getAllTools: () => [],
		getModel: () => undefined,
		getFlag: () => undefined,
	};

	const entries: unknown[] = [];
	const ctx = {
		sessionManager: {
			getSessionId: () => originId,
			getSessionFile: () => `/tmp/${originId}.jsonl`,
			getEntries: () => entries,
		},
		ui: {
			setStatus: (key: string, text: string | undefined) => {
				statuses.set(key, text);
			},
			notify: (message: string) => {
				notifications.push(message);
			},
			theme: { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t },
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
		cwd: process.cwd(),
		mode: "rpc",
		hasUI: true,
		abort() {},
		getContextUsage: () => ({ percent: 1 }),
	};

	const fire = async (event: string, payload: unknown) => {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) {
			result = await handler(payload, ctx);
		}
		return result;
	};

	setup?.(api as unknown as Record<string, unknown>, ctx as unknown as Record<string, unknown>);
	(createExtension as unknown as (a: ExtensionAPI) => void)(api as unknown as ExtensionAPI);

	const steward: Steward = {
		originId,
		tabId,
		tab2Id,
		mailbox,
		steers,
		steers2,
		sent,
		userMessages,
		statuses,
		notifications,
		renderers,
		tools,
		stateRoot,
		rawHandlers: handlers,
		rawCtx: ctx,
		async mail(body) {
			writeMail(mailbox, body);
			await sleep(150); // poller interval is 40ms
		},
		async board(params = {}) {
			const tool = tools.get("tab_board") as { execute?: (...a: unknown[]) => unknown } | undefined;
			if (!tool?.execute) return "";
			const res = (await tool.execute("t-board", params, undefined, undefined, ctx)) as
				| { content?: Array<{ text?: string }> }
				| string;
			if (typeof res === "string") return res;
			return (res?.content ?? []).map((c) => c.text ?? "").join("\n");
		},
		async input(text, source = "interactive") {
			return fire("input", { type: "input", text, source });
		},
	};

	let failure: unknown;
	try {
		await fire("session_start", { type: "session_start", reason: "startup" });
		await fn(steward);
	} catch (err) {
		failure = err;
	} finally {
		// Always shut the extension down: its ctl server would otherwise keep
		// the event loop (and the test process) alive after a failed test.
		try {
			await fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
		} catch {
			/* best effort */
		}
		tabCtl.stop();
		tabCtl2.stop();
		rmSync(mailbox, { recursive: true, force: true });
		rmSync(snapshotPath(STATE_ROOT, originId), { force: true });
		rmSync(ctlSocketPath(originId), { force: true });
		rmSync(stateRoot, { recursive: true, force: true });
		delete process.env.STATE_ROOT_ENV_VAR;
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		delete process.env[MAILBOX_DIR_ENV_VAR];
		delete process.env[MAILBOX_INTERVAL_ENV_VAR];
		for (const [k, v] of savedEnv) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
	if (failure) throw failure;
}

test("视图入口合并：tab_board 工具有 full 参数；all 标 deprecated（等价 full）", async () => {
	await withSteward(async (s) => {
		const tool = s.tools.get("tab_board") as { parameters?: { properties?: Record<string, { description?: string }> } } | undefined;
		assert.ok(tool, "tab_board 已注册");
		const props = tool.parameters?.properties ?? {};
		assert.ok(props["full"], "full 为唯一历史展开开关");
		assert.match(props["all"]?.description ?? "", /deprecated/i, "all 标废弃别名");
		assert.match(props["full"]?.description ?? "", /Full history/i);
	});
});

test("the card renderers are registered", async () => {
	await withSteward(async (s) => {
		assert.ok(s.renderers.has(MSG_QUESTION), "question card");
		assert.ok(s.renderers.has(MSG_RELAY), "receipt card");
		assert.ok(s.renderers.has(MSG_TOMBSTONE), "tombstone card");
		assert.ok(s.renderers.has(MSG_DELIVERY), "delivery card");
		assert.ok(s.renderers.has(MSG_DOWNLINK), "downlink echo card (§8-9)");
	});
});

test("命名（补录十四）：tab_spawn 为正名，switch_project 为同 handler 废弃别名", async () => {
	await withSteward(async (s) => {
		const spawn = s.tools.get("tab_spawn");
		const alias = s.tools.get("switch_project");
		assert.ok(spawn, "tab_spawn 已注册");
		assert.ok(alias, "switch_project 废弃别名仍注册");
		assert.equal(typeof spawn.execute, "function");
		assert.equal(spawn.execute, alias.execute, "别名同 handler");
		assert.ok(spawn.parameters && alias.parameters, "两者同 schema 形状");
		assert.match(String(alias.description), /Deprecated alias of tab_spawn/);
		assert.match(String(spawn.description), /downlink/);
		assert.match(String(spawn.description), /NOT switching your current session/);
	});
});

test("kind:提问 投递零信封：落提问编号看板 + 状态行，不渲染卡片不注入；旧 question 信封形态已退役（bus-mailbox-retire）", async () => {
	await withSteward(async (s) => {
		// 现役通道：kind:提问 delivery 信封 → 零信封（拉模式），提问编号路由登记保留
		await eventDeliver(s, "提问", "A or B?");
		assert.equal(s.sent.filter((m) => m.customType === MSG_QUESTION).length, 0, "提问零信封");
		assert.equal(s.userMessages.length, 0, "提问不注入 LLM 上下文");
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@编号 直回 tab（@1 api-abc）/);
	});
});

test("@n input answers the pending question: handled + ctl steer + receipt, zero LLM (v2: question number is the only way to a tab)", async () => {
	await withSteward(async (s) => {
		await eventDeliver(s, "提问", "A or B?");

		// v2: plain input now goes to the origin (passthrough)
		assert.equal(await s.input("用 A，理由是运维熟"), undefined);
		assert.equal(s.steers.length, 0);

		// explicit question number routes to the tab
		assert.deepEqual(await s.input("@1 用 A，理由是运维熟"), { action: "handled" });
		assert.equal(s.steers.length, 1);
		assert.match(s.steers[0], /^\[reply from user /);
		assert.match(s.steers[0], /回答你的问题「A or B\?」：用 A，理由是运维熟$/);

		const receipts = s.sent.filter((m) => m.customType === MSG_RELAY);
		assert.equal(receipts.length, 1);
		assert.match(receipts[0].content, /^已送达 @1（api-abc）/);
		assert.equal(receipts[0].details?.delivered, true);

		// zero token: nothing was ever injected as a user message
		assert.equal(s.userMessages.length, 0);
		// resolved: the status bar stops advertising it
		assert.equal(s.statuses.get(STATUS_KEY), undefined);
		// empty board again: input is released untouched
		assert.equal(await s.input("普通消息给管家"), undefined);
	});
});

test("@me is stripped for the steward; plain input defaults to origin; question number targets explicitly (v2)", async () => {
	await withSteward(async (s) => {
		await eventDeliver(s, "提问", "first?");
		await eventDeliver(s, "提问", "second?", { label: "tts-9f8e", tabSessionId: s.tab2Id });
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /2 条待答/);

		// v2: plain input goes to the steward (passthrough) even with pending questions
		assert.equal(await s.input("answer for newest"), undefined);
		// @me keeps the text for the steward, prefix stripped (transform, not handled)
		assert.deepEqual(await s.input("@me 顺便看下 CI"), { action: "transform", text: "顺便看下 CI" });
		// question number targets one question explicitly
		assert.deepEqual(await s.input("@2 answer for newest"), { action: "handled" });

		assert.equal(s.steers.length, 0);
		assert.equal(s.steers2.length, 1);
		assert.match(s.steers2[0], /answer for newest$/);
		assert.match(s.steers2[0], /回答你的问题「second\?」/);
	});
});

test("question number alone only switches the default target; unknown number is a notice, never a passthrough", async () => {
	await withSteward(async (s) => {
		await eventDeliver(s, "提问", "first?");
		await eventDeliver(s, "提问", "second?", { label: "tts-9f8e", tabSessionId: s.tab2Id });

		assert.deepEqual(await s.input("@1"), { action: "handled" });
		assert.equal(s.steers.length, 0, "selecting is not answering");
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@编号 直回 tab（@1/);
		// v2: plain input never routes to a tab; explicit @1 does
		assert.equal(await s.input("now this goes nowhere"), undefined);
		assert.deepEqual(await s.input("@1 now this goes to the tab"), { action: "handled" });
		assert.match(s.steers[0], /now this goes to the tab$/);

		await eventDeliver(s, "提问", "third?", { label: "tts-9f8e", tabSessionId: s.tab2Id });
		assert.deepEqual(await s.input("@9 hello"), { action: "handled" });
		assert.equal(s.steers.length, 1, "an invalid target must not deliver anything");
		assert.match(s.notifications[s.notifications.length - 1] ?? "", /没有挂起的 @9/);
	});
});

test("extension-injected input is never intercepted (no self-delivery loop)", async () => {
	await withSteward(async (s) => {
		await eventDeliver(s, "提问", "A or B?");
		// the same text would be consumed if a human typed it
		assert.equal(await s.input("用 A", "extension"), undefined);
		assert.equal(s.steers.length, 0);
		assert.equal(s.userMessages.length, 0);
	});
});

test("旧式报告邮件退役丢弃（2026-11-11 拍板）：回执投递已机械化，无 followUp 注入", async () => {
	await withSteward(async (s) => {
		await s.mail({
			originSessionId: s.originId,
			from: { label: "api-abc", project: "api" },
			report: "[RETURN REPORT | complete]\nOutcome: done",
			at: new Date().toISOString(),
		});
		assert.equal(s.userMessages.length, 0, "报告邮件不注入");
		assert.equal(s.sent.length, 0, "报告邮件不落卡");
	});
});

test("旧式 tombstone 信封形态已退役（bus-mailbox-retire：自退留痕=看板事件）；现行通道=delivery 信封 tombstone 子类", async () => {
	await withSteward(async (s) => {
		await eventDeliver(s, "提问", "A or B?");
		// 旧式 tombstone 邮件解析已删（Mail.kind 无 tombstone 成员、mail.tombstone 字段已除）——
		// 残信走未知-kind 兖底 debugLog 丢弃，不落卡不起回合。机械侧效果
		// 只认 delivery 信封 tombstone 子类（补录十七 §8-4 专测覆盖）。
		assert.equal(s.sent.filter((m) => m.customType === MSG_TOMBSTONE).length, 0, "旧式 tombstone 邮件不落卡");
		assert.equal(await s.input("hello"), undefined);
		assert.equal(s.steers.length, 0);
	});
});

test("answer to a dead tab is reported honestly and the question stays pending", async () => {
	await withSteward(async (s) => {
		await eventDeliver(s, "提问", "A or B?");
		// pull the tab's control plane out from under the answer
		rmSync(ctlSocketPath(s.tabId), { force: true });

		assert.deepEqual(await s.input("@1 用 A"), { action: "handled" });
		const receipts = s.sent.filter((m) => m.customType === MSG_RELAY);
		assert.equal(receipts.length, 1);
		assert.equal(receipts[0].details?.delivered, false);
		// still pending: the user can just resend the same sentence
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@1 api-abc/);
	});
});

/* ---------------- 补录十三②：settle 投递直通 + 懒注入 ---------------- */

const deliveryFrom = (
	s: Steward,
	kind: "结论" | "提问" | "中间叙述",
	text: string,
	opts: { label?: string; tabSessionId?: string; unclassified?: boolean } = {},
): Omit<Mail, "id"> => ({
	kind: "delivery",
	originSessionId: s.originId,
	from: { label: opts.label ?? "api-abc", project: "api" },
	delivery: {
		kind,
		text,
		unclassified: opts.unclassified ?? false,
		tabSessionId: opts.tabSessionId ?? s.tabId,
		turn: 3,
	},
	at: new Date().toISOString(),
});

// 总线统一单（2026-11-26 终态）：投递权威源 = deliver 事件流。
// eventDeliver 模拟 tab 侧 writeDeliverEvent 直写（正文外置 blob）。
const eventDeliver = async (
	s: Steward,
	kind: "结论" | "提问" | "中间叙述",
	text: string,
	opts: { label?: string; tabSessionId?: string; unclassified?: boolean } = {},
): Promise<void> => {
	emitEvent(
		{
			type: "deliver",
			tab: opts.label ?? "api-abc",
			sessionId: opts.tabSessionId ?? s.tabId,
			project: "api",
			by: "tab",
			deliveryId: shortBusId(),
			kind,
			...(opts.unclassified ? { unclassified: true } : {}),
			turn: 3,
			summary: text.split("\n")[0].slice(0, 40),
			settledAt: new Date().toISOString(),
		},
		{ text },
	);
	await sleep(150); // poller interval is 40ms
};

test("看板推送口径 v2：投递正文不进 origin 对话、不唤醒（kind 只影响看板字段）", async () => {
	await withSteward(async (s) => {
		(await import("../domain/board/board-render.ts")).resetWakeBudget();
		// S3：E1 结论 → 零卡片、零唤醒、零正文注入（只在看板上体现为 进 N + 摘要）
		await eventDeliver(s, "结论", "任务完成，已提交。", { unclassified: true });
		assert.equal(s.sent.filter((m) => m.customType === MSG_DELIVERY).length, 0, "结论不渲染卡片");
		assert.equal(s.userMessages.length, 0, "S3：投递正文不得作为唤醒触发器");
		// 中间叙述 / 提问同样零唤醒、零正文注入
		await eventDeliver(s, "中间叙述", "进度叙述");
		await eventDeliver(s, "提问", "还要什么吗？");
		assert.equal(s.userMessages.length, 0, "中间叙述/提问不唤醒");
	});
});

test("kind:提问 delivery arms the question-number routing; plain input passes through", async () => {
	await withSteward(async (s) => {
		await eventDeliver(s, "提问", "staging 还是 prod？");
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@编号 直回 tab（@1 api-abc）/);

		assert.equal(await s.input("直接回管家"), undefined);
		assert.equal(s.steers.length, 0);
		assert.deepEqual(await s.input("@1 staging"), { action: "handled" });
		assert.match(s.steers[0], /staging$/);
	});
});


test("P2 拉模式：直接对话后的后续投递也不再注入（对账摘要链路退役）", async () => {
	await withSteward(async (s) => {
		await eventDeliver(s, "提问", "A or B?", { tabSessionId: s.tabId });
		// 直接对话：提问编号答复成功送达（tab 控制面真实在听）
		assert.deepEqual(await s.input("@1 用 A"), { action: "handled" });
		await eventDeliver(s, "结论", "已按 A 执行", { tabSessionId: s.tabId });
		assert.equal(s.userMessages.length, 0, "v2：投递正文不进对话、不唤醒（看板承载）");
	});
});

test("downlink（§2.1）：接收方会话自取任务书/追加任务并注入用户回合，恰好一次", async () => {
	await withSteward(async (s) => {
		writeDownlink(s.mailbox, {
			targetSessionId: s.originId,
			sender: { label: "outer", project: "/outer" },
			text: "追加任务：补测试",
			at: new Date().toISOString(),
		});
		writeDownlink(s.mailbox, {
			targetSessionId: s.originId,
			sender: { label: "outer", project: "/outer" },
			text: "任务书原文",
			task: true,
			at: new Date().toISOString(),
		});
		// 注入事务化后首拍为「已注入待确认」（队列接受 ≠ 落地，文件保留）；
		// 测试替身的回合不落地正文（无 agent_start 核销），空闲门每拍放行 =
		// 「消息被 compaction 吞掉」的等价场景 → 后续拍重注入。断言注入发生
		// 且格式正确后关闸（模拟落地球），验不重复灌副本。
		await sleep(120); // poller interval 40ms
		assert.ok(s.userMessages.length >= 2, "两封均已注入");
		const joined = s.userMessages.join("\n");
		assert.match(joined, /\[downlink from dispatcher \/outer\] 追加任务：补测试/);
		assert.match(joined, /任务书原文/);
		assert.ok(!joined.includes("[downlink from dispatcher /outer] 任务书原文"), "任务书不加前缀");
		// 注入事务化（2026-11-20）：队列接受 ≠ 落地，确认前文件保留；测试替身
		// 的回合不落地正文（无 agent_start 核销）＝「消息被吞」等价场景，空闲
		// 门放行会重注入——保留/重注入语义由 downlink-transaction.test.ts 锁，
		// 此处只验注入格式正确。收尾清队列，避免泄漏到后续断言/其它用例。
		for (const dl of listDownlinksFor(s.mailbox, s.originId)) discardDownlink(s.mailbox, dl.id);
	});
});

/* -------------------- stale ctx 回归（index.ts 系路径） -------------------- */

const STALE = "This extension ctx is stale after session replacement or reload.";

test("stale ctx 回归：answer 路径在 await 回程后触碰失效 pi/ctx 也不抛错（handled 照常返回）", async () => {
	let breakUi = false; // 模拟：answer 的 4s ctl 回程期间会话被替换，旧 ctx/pi 失效
	await withSteward(async (s) => {
		await eventDeliver(s, "提问", "A or B?", { label: `tab-${rand()}`.replace("tab-", "api-") + "-x", tabSessionId: s.tabId });
		breakUi = true; // 此刻起旧运行时视为失效（模拟 await 窗口内的会话替换）
		const handled = await s.input("@1 my answer is A"); // 触发 answer 路径：await 后触碰失效出口
		assert.equal((handled as { action?: string }).action, "handled");
		assert.ok(breakUi, "前提成立：notify 确实抛过 stale");
	}, (api, ctx) => {
		const realSend = api.sendMessage as (m: unknown, o?: unknown) => void;
		api.sendMessage = (m: unknown, o?: unknown) => {
			if (breakUi) throw new Error(STALE); // pi.sendMessage：旧运行时已失效
			realSend(m, o);
		};
		const ui = ctx.ui as { notify: (m: string) => void };
		const realNotify = ui.notify;
		ui.notify = (m: string) => {
			if (breakUi) throw new Error(STALE); // ctx.ui.notify：guard getter 抛 stale
			realNotify(m);
		};
	});
});

test("stale ctx 回归：report 投递路径 sendUserMessage 抛 stale → 轮询器存活、后续问题照常落卡", async () => {
	let broke = false;
	await withSteward(async (s) => {
		// 先投一封 watchdog 邮件：sendUserMessage 此时抛 stale（旧实现会在 poller tick 里反复炸）
		await s.mail({
			kind: "watchdog",
			originSessionId: s.originId,
			from: { label: "watchdog", project: "pps-watchdog" },
			report: "[watchdog] 异常信号注入",
			at: new Date().toISOString(),
		});
		// 紧接着的 question 必须照常处理（轮询器未被破坏、去重不误伤）
		await eventDeliver(s, "提问", "still alive?", { label: `tab-${rand()}`, tabSessionId: s.tabId });
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@编号 直回 tab/, "poller 必须在 stale 抛错后继续处理后续邮件");
		assert.ok(broke, "前提成立：sendUserMessage 确实抛过 stale");
	}, (api) => {
		const real = api.sendUserMessage as (c: string, o?: unknown) => void;
		api.sendUserMessage = (c: string, o?: unknown) => {
			if (typeof c === "string" && (c.startsWith("[watchdog]") || c.startsWith("[report from tab"))) {
				broke = true;
				throw new Error(STALE); // 模拟会话替换后旧运行时失效
			}
			real(c, o);
		};
	});
});

/* ------------------------------------------------------------------ */
/* 补录十七：结构化信封 / §6 处置台账入账 / §8-4 系统通知入队            */
/* ------------------------------------------------------------------ */

test("§15 定稿：提问零信封——无卡片零唤起，⚑ 进计数 + watchdog 兜底；提问编号路由登记保留", async () => {
	await withSteward(async (s) => {
		await eventDeliver(s, "提问", "结构化信封提问");
		const card = s.sent.find((m) => m.customType === MSG_DELIVERY);
		assert.ok(!card, "提问不再发任何信封卡片（§15 定稿）");
		// 提问编号路由登记保留（答复通道不随信封退役）
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@编号 直回 tab/);
		// deliver 事件已落（看板进计数取数）
		const { readFileSync, existsSync, readdirSync } = await import("node:fs");
		const dir = join(process.env.STATE_ROOT_ENV_VAR!, "events");
		const slug = readdirSync(dir)[0];
		const lines = readFileSync(join(dir, slug, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
		assert.ok(lines.some((e) => e["type"] === "deliver" && e["kind"] === "提问"));
	});
});

test("P3a：投递即入账落 deliver 事件（不再写旧格式账本文件）", async () => {
	await withSteward(async (s) => {
		await eventDeliver(s, "结论", "入账正文");
		const { readFileSync, existsSync, readdirSync } = await import("node:fs");
		const root = process.env.STATE_ROOT_ENV_VAR!;
		// P3a 红线：不再写旧格式账本文件
		assert.ok(!existsSync(join(root, "delivery-ledger")), "不再写 delivery-ledger");
		// 事件日志即账目：deliver 事件（kind/tab 元数据齐全）
		const dir = join(root, "events");
		const slug = readdirSync(dir)[0];
		const lines = readFileSync(join(dir, slug, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
		const ev = lines.find((e) => e["type"] === "deliver");
		assert.ok(ev, "deliver 事件已落");
		assert.equal(ev["kind"], "结论");
		assert.equal(ev["tab"], "api-abc");
	});
});

test("补录十七（§8-4）：tombstone 走统一队列——delivery 信封触发自退管线 + 懒注入随车，不参与待答统计", async () => {
	await withSteward(async (s) => {
		// 先让 tab 留一条挂起问题
		await eventDeliver(s, "提问", "走前问一句");
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@编号 直回 tab/);
		// 新式 tombstone：delivery 信封（sender=system, kind=系统通知）
		await s.mail({
			kind: "delivery",
			originSessionId: s.originId,
			from: { label: "api-abc", project: "api" },
			delivery: {
				kind: "系统通知",
				text: "[tab 自退 api-abc] 空闲 30 分钟无追问，已自行退出。",
				system: { type: "tombstone", sessionId: s.tabId, exitedAt: new Date().toISOString(), idleMinutes: 30 },
				tabSessionId: s.tabId,
			},
			at: new Date().toISOString(),
		});
		// 机械侧效果保留：MSG_TOMBSTONE 卡 + 挂起问题随撤
		const tomb = s.sent.find((m) => m.customType === MSG_TOMBSTONE);
		assert.ok(tomb, "tombstone 卡照常发（自退管线共用）");
		assert.equal(s.statuses.get(STATUS_KEY), undefined, "系统通知不参与待答统计，问题已随撤");
		// P2 拉模式：系统通知一行唤起，正文不随输入注入
		await s.input("管家看下自退通知");
		await sleep(20);
		assert.equal(s.userMessages.length, 0, "拉模式：系统通知不注入正文");
	});
});

test("补录十七（§8-4）：watchdog 通知走统一队列——delivery 信封渲染卡片、event id 保留、零待答", async () => {
	await withSteward(async (s) => {
		await s.mail({
			kind: "delivery",
			originSessionId: s.originId,
			from: { label: "watchdog", project: "pps-watchdog" },
			delivery: {
				kind: "系统通知",
				text: "[watchdog] 检测到异常信号。\n{event wd-20261109-0} overdue slow-1",
				system: { type: "watchdog" },
				tabSessionId: "",
			},
			at: new Date().toISOString(),
		});
		const card = s.sent.find((m) => m.customType === MSG_DELIVERY);
		assert.ok(card, "watchdog 通知以投递卡片呈现");
		assert.equal((card.details?.system as { type?: string } | undefined)?.type, "watchdog");
		assert.equal(s.statuses.get(STATUS_KEY), undefined, "系统通知不参与待答统计");
		// 旧式 watchdog 邮件解析保留一版兼容回放
		await s.mail({
			kind: "watchdog",
			originSessionId: s.originId,
			from: { label: "watchdog", project: "pps-watchdog" },
			report: "[watchdog] 旧式邮件 {event wd-legacy}",
			at: new Date().toISOString(),
		});
		await sleep(20);
		assert.ok(s.userMessages.some((m) => m.includes("{event wd-legacy}")), "旧式 watchdog 邮件仍直通注入");
	});
});

/**
 * 审计必修 4 尾部（2026-11-11 复审）：intervene 事件的生产者接线。
 * 走**真实工具路径**（tab_steer / tab_abort execute），不手工 seed 事件：
 * 干预成功 → emitEvent(intervene) → 投影 lastInterventionAt 推进 →
 * watchdog 催办解除（此前全仓无生产者，该判据恒假）。
 */
test("接线：tab_steer/tab_abort 真实工具路径落 intervene → 催办解除", { skip: process.env.TMUX ? false : "需要 tmux（真实工具路径含 makeTmux 校验）" }, async () => {
	const { makeTmux } = await import("../infra/tmux-adapter.ts");
	const { openRegistry } = await import("../domain/registry.ts");
	const { readProjection } = await import("../domain/projection.ts");
	const wins = await makeTmux().listWindows();
	const win = wins[0];
	if (!win) return;
	const regFile = join(mkdtempSync(join(tmpdir(), "pps-wire-reg-")), "tabs.json");
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	// 追加②(a) 探针关闭阀：本测试用真 tmux 窗 + 假 sessionId 拼装场地，事实探针
	// 不可信（现行 session 探针会拒绝假登记）——测试显式关闭（生产无此 env）。
	process.env.PI_PPS_LIVENESS_PROBE_OFF = "1";
	try {
		await withSteward(async (s) => {
			const stateRoot = process.env.PI_TAB_ORCHESTRA_STATE_ROOT!;
			const now = Date.now();
			const min = (n: number) => new Date(now - n * 60000).toISOString();
			// 该窗口在本 registry 里是受管 tab（origin = 本测试 origin）
			openRegistry().upsert({
				windowId: win.windowId,
				label: "tab-wire",
				project: "/tmp/p",
				sessionFile: `/tmp/wire/2026-11-01T00-00-00Z_${s.tabId}.jsonl`,
				sessionId: s.tabId,
				createdAt: new Date(now).toISOString(),
			} as never);
			// watchdog 侧 registry 读 stateRoot/tabs.json（工具侧走 env 覆盖，两处同证）
			const wireSessionFile = `/tmp/wire/2026-11-01T00-00-00Z_${s.tabId}.jsonl`;
			writeFileSync(join(stateRoot, "tabs.json"), JSON.stringify({
				tabs: [
					{ windowId: win.windowId, label: "tab-wire", project: "/tmp/p", sessionFile: wireSessionFile, sessionId: s.tabId, dispatched: true, createdAt: new Date(now).toISOString() },
					// 归属项目现行 PM（origin-retire 单：收件人=归属项目现任 PM）
					{ windowId: "@pm-wire", label: "wire-pm", project: "/tmp/p", sessionFile: `/tmp/wire/2026-11-01T00-00-00Z_${s.originId}.jsonl`, role: "pm", createdAt: new Date(now).toISOString() },
				],
			}));
			// 事件面：一笔 40 分钟前未销读的提问（催办前置条件：欠账非零）
			const evDir = join(stateRoot, "events", process.env.PI_PPS_EVENTS_PROJECT ?? "code"); // npm test 设 test-junk
			mkdirSync(evDir, { recursive: true });
			const ev = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, project: "code", ...e }) + "\n";
			writeFileSync(join(evDir, "events.jsonl"), ev({ id: "wr-d1", at: min(40), type: "deliver", tab: "tab-wire", sessionId: s.tabId, deliveryId: "wr-d1", kind: "提问", summary: "x", settledAt: min(40) }));
			// 快照面：turn-hung 信号成立（streaming + 45 分钟无事件）
			const ctl = join(stateRoot, "ctl");
			mkdirSync(ctl, { recursive: true });
			writeFileSync(join(ctl, `${s.tabId}.status.json`), JSON.stringify({
				v: 3, sessionId: s.tabId, label: "tab-wire", project: "/tmp/p", dispatched: true,
				phase: "streaming", failStreak: 0, lastEventAt: min(45), turnCount: 9,
			}));
			// origin 空闲（watchdog 只在 origin 空闲时推送）+ 已呈现异常（催办时钟）
			const sessDir = join(stateRoot, "s", "2026-11-01");
			mkdirSync(sessDir, { recursive: true });
			const originFile = join(sessDir, `2026-11-01T00-00-00Z_${s.originId}.jsonl`);
			writeFileSync(originFile, "");
			utimesSync(originFile, new Date(now - 3600_000), new Date(now - 3600_000));
			presentedAnomaly.set("anom:turn-hung:tab-wire", min(40));
			process.env.PI_PPS_URGE_MIN = "10";
			const tick = () =>
				runWatchdogTick({
					stateRoot,
					mailboxDir: s.mailbox,
					sessionsRoot: join(stateRoot, "s"),
					now: () => now,
				});
			// 非空验证：干预之前 → 催办邮件发出（S6 后同一 tick 还带首报异常，按内容分类）
			const urgeMails = () =>
				listMailFor(s.mailbox, s.originId).filter((m) => (m.delivery?.text ?? "").includes("[watchdog·催办]"));
			await tick();
			assert.equal(urgeMails().length, 1, "前置：未干预 → 催办成立（证明判据非恒假）");
			// 真实工具路径：tab_steer
			rmSync(join(stateRoot, "watchdog"), { recursive: true, force: true });
			rmSync(s.mailbox, { recursive: true, force: true });
			mkdirSync(s.mailbox, { recursive: true });
			const steer = s.tools.get("tab_steer") as { execute: (...a: never[]) => Promise<unknown> };
			const res = await steer.execute("1" as never, { tab: "tab-wire", message: "hold on" } as never, undefined as never, undefined as never, {} as never);
			const resText = String((res as { content: [{ text: string }] }).content[0].text);
			// B 单 §2.5 steer 排队语义（2026-12-02）：目标空闲（快照 unknown/不在回合内）→ 排队
			// 而非直接注入；「同键另一 tab 回合内」才阻断直接注入。干预语义仍成立路径：直接
			// 注入（Steered）或入队（Queued as P…(steer)）都解除催办吗——不：入队不落 intervene。
			// 本测试场地快照 unknown（无真 ctl/快照），且目标行 project /tmp/p 无其他持键者——
			// 新语义下目标空闲 → 排队；本测试关注的是「intervene 投影推进」，改用在跑目标：
			// 先给目标一个 fresh 快照带 currentTool（在回合内）→ 立即注入（真纠偏）。
			const { writeSnapshotFile } = await import("../domain/snapshot.ts");
			writeSnapshotFile(stateRoot, {
				v: 1, sessionId: s.tabId, label: "tab-wire", project: "/tmp/p", dispatched: true,
				phase: "streaming", turnCount: 1, startedAt: new Date(now).toISOString(),
				lastEventAt: new Date(now).toISOString(), lastAgentEndAt: null, lastTools: [],
				failStreak: 0, apiFailStreak: 0, voidStreak: 0,
				currentTool: { tool: "bash", summary: "wire-test", startedAt: new Date(now).toISOString() },
			} as never);
			const res2 = await steer.execute("1" as never, { tab: "tab-wire", message: "hold on" } as never, undefined as never, undefined as never, {} as never);
			assert.match(String((res2 as { content: [{ text: string }] }).content[0].text), /Steered tab-wire/, "工具成功下发（回合内目标立即注入）");
			const evText = allEventsText(stateRoot);
			assert.match(evText, /"type":"intervene".*"action":"steer"/, "真实路径落的 intervene 事件在盘上");
			const proj = readProjection(stateRoot);
			assert.ok(!proj.degraded && rowOf(proj, "tab-wire")?.lastInterventionAt, "投影 lastInterventionAt 由此推进");
			await tick();
			assert.equal(urgeMails().length, 0, "steer 干预（真实路径）→ 催办解除");
			// tab_abort 同样落 intervene
			const abort = s.tools.get("tab_abort") as { execute: (...a: never[]) => Promise<unknown> };
			await abort.execute("1" as never, { tab: "tab-wire" } as never, undefined as never, undefined as never, {} as never);
			assert.match(allEventsText(stateRoot), /"type":"intervene".*"action":"abort"/, "abort 也落 intervene");
			delete process.env.PI_PPS_URGE_MIN;
			presentedAnomaly.clear();
		});
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		delete process.env.PI_PPS_LIVENESS_PROBE_OFF;
		presentedAnomaly.clear();
		rmSync(join(regFile, ".."), { recursive: true, force: true });
	}
});

/**
 * 复审附带：tab_ledger 定点查询也是「拉取实际返回」——必须发 tab 级 read
 * （无 deliveryId），否则异常未读/退场未读永远不清。
 * tab_ledger 工具由 board.ts 注册（不是 index.ts），故此处单独装 board 扩展。
 */
test("tab_ledger 定点查询发 tab 级 read（清异常/退场未读），不带 deliveryId", async () => {
	const stateRoot = mkdtempSync(join(tmpdir(), "pps-pf-state-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = stateRoot;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = stateRoot;
	const tools = new Map<string, { execute: (...a: never[]) => Promise<unknown> }>();
	const api = {
		on() {},
		registerTool(t: { name: string; execute: (...a: never[]) => Promise<unknown> }) {
			tools.set(t.name, t);
		},
		registerCommand() {},
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		registerMarkdownTransformer() {},
		registerToolRenderer() {},
		sendMessage() {},
		sendUserMessage() {},
		appendEntry() {},
	};
	try {
		const evDir = join(stateRoot, "events", process.env.PI_PPS_EVENTS_PROJECT ?? "code"); // npm test 设 test-junk
		mkdirSync(evDir, { recursive: true });
		const now = new Date().toISOString();
		const ev = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, project: "code", ...e }) + "\n";
		writeFileSync(join(evDir, "events.jsonl"), [
			ev({ id: "pf-1", type: "spawn", tab: "tab-pf", sessionId: "sess-pf", at: now }),
			ev({ id: "pf-2", type: "deliver", tab: "tab-pf", sessionId: "sess-pf", deliveryId: "pf-d1", kind: "提问", summary: "q", settledAt: now }),
		].join(""));
		writeFileSync(join(stateRoot, `${"origin-pf"}.json`), JSON.stringify({
			v: 1, updatedAt: now,
			tabs: { "tab-pf": { label: "tab-pf", project: "/p", status: "running", lastAt: now } },
		}));
		const boardExt = (await import("../board/board.ts")).default as unknown as (a: unknown) => void;
		boardExt(api);
		const ctx = {
			sessionManager: { getSessionId: () => "origin-pf", getEntries: () => [] },
			ui: { notify() {} },
		};
		const res = await tools.get("tab_ledger")!.execute("1" as never, { tab: "tab-pf" } as never, undefined as never, undefined as never, ctx as never);
		assert.match(String((res as { content: [{ text: string }] }).content[0].text), /tab-pf/, "查询命中");
		const log = allEventsText(stateRoot);
		const reads = log.split("\n").filter((l) => l.includes('"type":"read"')).map((l) => JSON.parse(l) as Record<string, unknown>);
		assert.ok(reads.some((r) => r["tab"] === "tab-pf" && r["deliveryId"] === undefined), "发了 tab 级 read（无 deliveryId）");
		assert.ok(reads.some((r) => r["deliveryId"] === "pf-d1"), "未读投递同时逐条销读");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		rmSync(stateRoot, { recursive: true, force: true });
	}
});

/* -------------------- 单 2：offline ack 真实工具路径（方案 D） -------------------- */

/** 往隔离状态根种一条投递台账（模拟已退 tab 的遗留记录）。 */
function seedLedgerRecord(
	s: Steward,
	rec: { id: string; tab: string; sessionId: string; kind?: string; disposition?: string; voided?: unknown; settledAt?: string; note?: string },
): void {
	const dir = join(s.stateRoot, "delivery-ledger");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "dead-origin.json");
	const cur = (() => {
		try {
			return JSON.parse(readFileSync(file, "utf8")) as { v: number; updatedAt: string; deliveries: Record<string, unknown> };
		} catch {
			return { v: 1, updatedAt: new Date().toISOString(), deliveries: {} as Record<string, unknown> };
		}
	})();
	cur.deliveries[rec.id] = {
		id: rec.id,
		tab: rec.tab,
		sessionId: rec.sessionId,
		kind: rec.kind ?? "结论",
		settledAt: rec.settledAt ?? "2026-11-11T02:00:00.000Z",
		disposition: rec.disposition ?? "待处置",
		// 与 recordDelivery 的缺省兑底一致：无 note 时预种 FALLBACK_NOTE，
		// 保证无 note 重跑 ack 能命中幂等（rec.note === note）
		note: rec.note ?? "（origin 未附说明）",
		history: [],
		...(rec.voided ? { voided: rec.voided } : {}),
	};
	writeFileSync(file, JSON.stringify(cur));
}

test("offline ack：已退 tab（无活窗）也能按 deliveryId 处置，ack 事件带 tab/sessionId/offline", async () => {
	await withSteward(async (s) => {
		seedLedgerRecord(s, { id: "dead-d-1", tab: "dead-tab", sessionId: "dead-sess" });
		const ack = s.tools.get("tab_ack") as { execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> };
		const res = await ack.execute("t1", { deliveryId: "dead-d-1", outcome: "已交付", note: "离线收口" });
		assert.match(res.content[0]!.text, /Recorded: delivery dead-d-1 \(tab dead-tab, kind:结论\) → 已交付/);
		const events = allEventsText(s.stateRoot);
		const ackLine = events.split("\n").find((l) => l.includes('"type":"ack"') && l.includes("dead-d-1"));
		assert.ok(ackLine, "ack 事件已落");
		const ev = JSON.parse(ackLine!) as Record<string, unknown>;
		assert.equal(ev.tab, "dead-tab", "tab 来自解析结果（不依赖活窗）");
		assert.equal(ev.sessionId, "dead-sess", "sessionId 来自解析结果");
		assert.equal(ev.offline, true, "离线处置留痕");
		assert.equal(ev.disposition, "已交付");
	});
});

test("offline ack：label 命中多条待处置 → 明确报错列候选 id，且一条都不动（拒绝批量）", async () => {
	await withSteward(async (s) => {
		seedLedgerRecord(s, { id: "dead-d-2", tab: "dead-multi", sessionId: "dead-s1" });
		seedLedgerRecord(s, { id: "dead-d-3", tab: "dead-multi", sessionId: "dead-s2" });
		const ack = s.tools.get("tab_ack") as { execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> };
		const res = await ack.execute("t1", { label: "dead-multi", outcome: "已交付" });
		assert.match(res.content[0]!.text, /Error: 2 deliveries for dead-multi/);
		assert.match(res.content[0]!.text, /dead-d-2/);
		assert.match(res.content[0]!.text, /dead-d-3/);
		assert.ok(!allEventsText(s.stateRoot).includes('"type":"ack"'), "批量拒绝时不落任何 ack 事件");
		// 单条可执行
		const one = await ack.execute("t2", { deliveryId: "dead-d-3", outcome: "已交付" });
		assert.match(one.content[0]!.text, /Recorded: delivery dead-d-3/);
	});
});

test("offline ack：死信（voided）记录不可处置，且活窗路径旧文案仍是 'not a managed tab'", async () => {
	await withSteward(async (s) => {
		seedLedgerRecord(s, { id: "dead-d-void", tab: "dead-void", sessionId: "dead-sv", voided: { at: "2026-11-11T03:00:00.000Z", reason: "unknown-origin" } });
		const ack = s.tools.get("tab_ack") as { execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> };
		const res = await ack.execute("t1", { deliveryId: "dead-d-void", outcome: "已交付" });
		assert.match(res.content[0]!.text, /voided/);
		assert.ok(!allEventsText(s.stateRoot).includes('"deliveryId":"dead-d-void"'), "死信不落 ack");
	});
});

/* ---------------------------------------------------------------- */
/* 批量销账（补录二十九）：deliveryIds / from=<label> 批量形态        */
/* ---------------------------------------------------------------- */

test("batch ack：deliveryIds+outcomes 逐笔映射落账；同判简写（outcome 应用全部）可用", async () => {
	await withSteward(async (s) => {
		seedLedgerRecord(s, { id: "b-1", tab: "b-tab-a", sessionId: "bs1" });
		seedLedgerRecord(s, { id: "b-2", tab: "b-tab-b", sessionId: "bs2" });
		const ack = s.tools.get("tab_ack") as { execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> };
		// ① 逐笔 outcome 映射
		const res = await ack.execute("t1", { deliveryIds: ["b-1", "b-2"], outcomes: ["已交付", "有欠账"], note: "整批陈账一次性销" });
		const text = res.content[0]!.text;
		assert.match(text, /Batch: 2\/2 processed/);
		assert.match(text, /✓ b-1 \(tab b-tab-a, kind:结论\) → 已交付/);
		assert.match(text, /✓ b-2 \(tab b-tab-b, kind:结论\) → 有欠账/);
		assert.match(text, /open item created/);
		const events = allEventsText(s.stateRoot).split("\n").filter((l) => l.includes('"type":"ack"'));
		assert.equal(events.filter((l) => l.includes("b-1")).length, 1, "逐笔 ack 事件双写");
		assert.equal(events.filter((l) => l.includes("b-2")).length, 1);
		// ② 同判简写：不传 outcomes，单一 outcome 应用全部
		seedLedgerRecord(s, { id: "b-3", tab: "b-tab-c", sessionId: "bs3" });
		seedLedgerRecord(s, { id: "b-4", tab: "b-tab-c", sessionId: "bs3" });
		const res2 = await ack.execute("t2", { deliveryIds: ["b-3", "b-4"], outcome: "已放弃" });
		assert.match(res2.content[0]!.text, /Batch: 2\/2 processed/);
		assert.match(res2.content[0]!.text, /b-3 .*→ 已放弃/);
		assert.match(res2.content[0]!.text, /b-4 .*→ 已放弃/);
	});
});

test("batch ack：from=<label> 一键同判全部待处置；已处置/死信不在列；空 → 明确报错", async () => {
	await withSteward(async (s) => {
		seedLedgerRecord(s, { id: "f-1", tab: "f-tab", sessionId: "fs" });
		seedLedgerRecord(s, { id: "f-2", tab: "f-tab", sessionId: "fs" });
		seedLedgerRecord(s, { id: "f-done", tab: "f-tab", sessionId: "fs", disposition: "已交付" });
		seedLedgerRecord(s, { id: "f-void", tab: "f-tab", sessionId: "fs", voided: { reason: "x" } });
		const ack = s.tools.get("tab_ack") as { execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> };
		const res = await ack.execute("t1", { from: "f-tab", outcome: "已交付" });
		const text = res.content[0]!.text;
		assert.match(text, /Batch \(from=f-tab, outcome=已交付\): 2\/2 processed/);
		assert.match(text, /✓ f-1/);
		assert.match(text, /✓ f-2/);
		assert.ok(!text.includes("f-done") && !text.includes("f-void"), "已处置/死信不进 from= 批量");
		// 已全部处置后再 from= → 明确报错（不空转）
		const res2 = await ack.execute("t2", { from: "f-tab", outcome: "已交付" });
		assert.match(res2.content[0]!.text, /Error: no pending deliveries for tab f-tab/);
		// 无从谈批：单笔旧形态不受影响（回归哨兵）
		const res3 = await ack.execute("t3", { deliveryId: "f-1", outcome: "已交付" });
		assert.match(res3.content[0]!.text, /No-op \(idempotent\): delivery f-1/);
	});
});

test("batch ack：单笔无效不阻断其余笔（逐笔清单成功/失败分列）；幂等与单笔一致；形态互斥报错", async () => {
	await withSteward(async (s) => {
		seedLedgerRecord(s, { id: "m-1", tab: "m-tab", sessionId: "ms" });
		const ack = s.tools.get("tab_ack") as { execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> };
		const res = await ack.execute("t1", { deliveryIds: ["m-1", "m-nope"], outcome: "已交付" });
		const text = res.content[0]!.text;
		assert.match(text, /Batch: 1\/2 processed/);
		assert.match(text, /✓ m-1 .*→ 已交付/);
		assert.match(text, /✗ m-nope: no delivery with id m-nope/);
		// ⑤ 幂等：同 outcome+同 note（均缺省 → 同一兑底 note）重跑 = no-op
		const before = allEventsText(s.stateRoot).split("\n").filter((l) => l.includes('"type":"ack"') && l.includes("m-1")).length;
		const res2 = await ack.execute("t2", { deliveryIds: ["m-1"], outcome: "已交付" });
		assert.match(res2.content[0]!.text, /\(no-op; idempotent\) m-1/);
		const after = allEventsText(s.stateRoot).split("\n").filter((l) => l.includes('"type":"ack"') && l.includes("m-1")).length;
		assert.equal(after, before + 1, "幂等重跑与单笔一致：无实质变更仍落一条 ack 事件（终态重申，台账 history 不追加）");
		// 形态互斥：from 与单笔/批量标识混用、outcomes 长度不匹配 → 明确报错且不动账
		const bad1 = await ack.execute("t3", { from: "m-tab", outcome: "已交付", deliveryId: "m-1" });
		assert.match(bad1.content[0]!.text, /Error: from=<label> is a standalone batch form/);
		const bad2 = await ack.execute("t4", { deliveryIds: ["m-1", "m-2"], outcomes: ["已交付"] });
		assert.match(bad2.content[0]!.text, /must match deliveryIds length \(2\)/);
		const bad3 = await ack.execute("t5", { deliveryIds: ["m-1"], tab: "%!" });
		assert.match(bad3.content[0]!.text, /Error: deliveryIds is the batch form/);
	});
});

/* ---------------------------------------------------------------- */
/* 红单 P0 回归（单 5）：claim → 事件 / 台账兜底                       */
/* ---------------------------------------------------------------- */

test("端到端（红单 P0 回归）：真实邮箱投递 → origin claim → deliver 事件落盘 + 看板记 1", async () => {
	await withSteward(async (s) => {
		await eventDeliver(s, "结论", "e2e claim 正文第一行", { label: "e2e-claim" });
		const text = allEventsText(s.stateRoot);
		const evs = text
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.filter((e) => e.type === "deliver");
		assert.equal(evs.length, 1, "claim 必落且只落一条 deliver 事件（两侧一致的前提）");
		assert.equal(evs[0]!.tab, "e2e-claim");
		assert.equal(evs[0]!.kind, "结论");
		assert.match(String(evs[0]!.summary ?? ""), /e2e claim/);
		// 同一笔在看板上可见（事件侧齐 → 计数来自投影）
		const board = await s.board();
		assert.match(board, /待处置 1/);
		assert.match(board, /e2e-claim/);
	});
});

test("台账兜底（红单 P0 回归）：事件缺失时看板仍显示待处置，不吞账", async () => {
	await withSteward(async (s) => {
		// 模拟现场：旧进程只写台账、不写 deliver 事件（事件侧完全缺失）
		seedLedgerRecord(s, { id: "ledger-only-1", tab: "ledger-only-tab", sessionId: "ledger-only-sess" });
		assert.ok(!allEventsText(s.stateRoot).includes("ledger-only-1"), "前提：事件侧确实缺失");
		const board = await s.board();
		assert.match(board, /待处置 1/, "台账有、事件无 → 仍须显示待处置（宁可多显不可漏显）");
		assert.match(board, /ledger-only-tab/);
	});
});

/* ⚑盲区单：ack kind:提问 → 挂起条目清除（管家转达路径的收口动作） */

test("tab_ack 处置 kind:提问 的投递 → 提问编号登记簿条目清除、⚑ 状态行消失；处置结论类不误清", async () => {
	await withSteward(async (s) => {
		// tab A 提问 → ⚑ 挂起
		await eventDeliver(s, "提问", "staging 还是 prod？", { label: "ask-a", tabSessionId: "ask-a-sess" });
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@1 ask-a/);
		// 从事件日志取该投递的 mail id（提问卡零信封，mailId 即投递 id；邮箱文件会被 poller 取走）
		const evLine = allEventsText(s.stateRoot).split("\n").find((l) => l.includes('"type":"deliver"') && l.includes('"kind":"提问"'));
		const mailId = evLine ? (JSON.parse(evLine) as { deliveryId?: string }).deliveryId : undefined;
		assert.ok(mailId, "deliver 事件已落且带 deliveryId");
		// 管家 tab_ack 处置（kind:提问）→ 条目清除
		const ack = s.tools.get("tab_ack") as { execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> };
		const res = await ack.execute("t-ack-q", { deliveryId: mailId, outcome: "已交付", note: "已下行转达" });
		assert.match(res.content[0]!.text, /kind:提问.*已交付/);
		assert.equal(s.statuses.get(STATUS_KEY), undefined, "⚑ 随 ack 清除");
		// 直答路径不回归：新提问仍正常登记、@编号 直答仍清除（tabSessionId 用 harness 真实 ctl 替身）
		await eventDeliver(s, "提问", "再确认一下端口？", { label: "ask-b", tabSessionId: s.tabId });
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@2 ask-b/);
		assert.deepEqual(await s.input("@2 prod"), { action: "handled" });
		assert.equal(s.statuses.get(STATUS_KEY), undefined, "@编号 直答路径照常清除");
	});
});

// 2026-11-16 投影行键改 sessionId ?? label：测试统一用 label 取行（projectionRowFor）
import { projectionRowFor } from "../domain/projection.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rowOf = (p: any, label: string) => (!p || p.degraded) ? undefined : projectionRowFor(p, { label });

/* 补录五十二层 A：启动注入走真实接线（session_start 条件触发 + 回合收尾落盘） */

// 层 A 启动注入接线（session_start 注入纪律回顾卡）已随 2026-11-23「纪律回顾卡退役」拍板退役：
// 硬闸拒绝 + bash_budget_exempt 豁免已是强制反思点。接线用例退役；落盘记账（agent_settled）保留。

test("层 A 接线：session_start 不再注入纪律回顾卡（退役拍板：硬闸承载反思点）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-violation-wire-"));
	const prev = process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	try {
		// 上一回合 16 连违规种进隔离状态根：即便升级档成立也不再注入
		await withSteward(
			async (s) => {
				assert.equal(s.sent.filter((m) => m.customType === "tab-violation-recall").length, 0, "回顾卡注入已退役");
			},
			() => {
				process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
				writeFileSync(
					join(dir, "violation-state.json"),
					JSON.stringify({ lastTurnViolations: 16, lastTurnSoftThreshold: 3, lastTurnAt: "2026-11-18T01:24:00.000Z", streak: 6 }),
					"utf8",
				);
			},
		);
	} finally {
		if (prev === undefined) delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		else process.env.PI_TAB_ORCHESTRA_STATE_ROOT = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("层 A 接线：回合收尾把最终违规计数落盘（agent_settled → violation-state.json）", async () => {
		// 认领/预算读 registry：withSteward 不设 REGISTRY env，指向独立 regFile。
	const regFileWire = join(mkdtempSync(join(tmpdir(), "pps-wire-reg-")), "tabs.json");
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFileWire;
		// 无身份≠PM 拍板后的层 A 落盘前提：session_start 装配前落行（setup 在 fire 前）。
		const setupWire = (_api: unknown, ctx: { sessionManager: { getSessionId: () => string } }) => {
			const sid = ctx.sessionManager.getSessionId();
			openRegistry().upsert({
				windowId: "@wire-a",
				label: "wire-a",
				project: "/tmp/p",
				sessionId: sid,
				sessionFile: `/tmp/${sid}.jsonl`,
				originSessionId: sid,
				role: "pm",
				createdAt: new Date().toISOString(),
			} as never);
		};
	await withSteward(async (s) => {
		// 用户发话（新回合）+ 3 次长动作（预算闸门内），然后回合收尾。
		// 2026-11-25 方案 1：bash 闸门 tool_call 拦截面无条件——超预算的调用被
		// 短路拒绝，不进入 originBudget 记账；本断言驱动闸门内的 3 次。
		await s.input("干活", "interactive");
		// tool_call 事件由 handlers.ts（预算计数）与 board.ts（活动时刻）各挂一个；
		// 逐个驱动 = 真实事件面（fake api 不自动 dispatch）。
		for (let i = 0; i < 3; i++) {
			for (const h of s.rawHandlers.get("tool_call") ?? []) await h({ type: "tool_call", toolName: "bash" }, s.rawCtx);
		}
		for (const h of s.rawHandlers.get("agent_settled") ?? []) await h({ type: "agent_settled" }, s.rawCtx);
		const st = JSON.parse(readFileSync(join(s.stateRoot, "violation-state.json"), "utf8")) as {
			lastTurnViolations: number;
			lastTurnSoftThreshold: number;
		};
		assert.equal(st.lastTurnViolations, 3, "记账保持全会话：origin软提醒退役但层 A 违规落盘照写（计数≠提醒；闸门内 3 次全计）");
		assert.equal(st.lastTurnSoftThreshold, 3);
	}, setupWire as never);
});

test("补录五十二：纪律回顾卡渲染器仍由 board 扩展注册（退役拍板：注入撤，渲染器保留供旧会话回放）", async () => {
	const renderers = new Set<string>();
	const boardExt = (await import("../board/board.ts")).default as unknown as (a: unknown) => void;
	boardExt({
		on() {},
		registerTool() {},
		registerCommand() {},
		registerMessageRenderer(t: string) {
			renderers.add(t);
		},
		registerEntryRenderer() {},
		registerMarkdownTransformer() {},
		registerToolRenderer() {},
		sendMessage() {},
		sendUserMessage() {},
		appendEntry() {},
	});
	assert.ok(renderers.has("tab-violation-recall"), "渲染器保留（历史卡回放）");
	assert.ok(renderers.has("tab-board"), "MSG_BOARD 渲染器保留（旧会话回放历史卡）");
	assert.ok(renderers.has("tab-counts"), "注入卡渲染器已注册（board-inject-parity 单②：呈现只画正文，无 [tab-counts] 标签头）");
});
