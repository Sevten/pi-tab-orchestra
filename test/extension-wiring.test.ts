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
 * (PI_PROJECT_SWITCHER_MAILBOX) so the test never touches the user's mailbox.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import createExtension from "../index.ts";
import { CtlServer } from "../ctl-socket.ts";
import { ctlSocketPath, snapshotPath, STATE_ROOT } from "../snapshot.ts";
import { MAILBOX_DIR_ENV_VAR, MAILBOX_INTERVAL_ENV_VAR, writeMail, type Mail } from "../mailbox.ts";
import { MSG_QUESTION, MSG_RELAY, MSG_DELIVERY, MSG_DOWNLINK, MSG_TOMBSTONE, STATUS_KEY } from "../questions.ts";
import { writeDownlink, listDownlinksFor } from "../downlink.ts";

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
	/** Mail as the tab would send it (then wait for the poller to pick it up). */
	mail(body: Omit<Mail, "id">): Promise<void>;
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
	process.env.PI_PROJECT_SWITCHER_STATE_ROOT = stateRoot; // dispositions 账本逐调用读（场地隔离）
	// 场地净化：测试可能在被派遣 tab 进程里跑（继承 PI_PROJECT_SWITCHER_TAB/
	// _DOWNLINK 等派遣 env），否则 mailboxDir 解析到真实邮箱、测试邮件永远
	// 不被轮询到（2026-11-09 disposition-ledger tab 实证 14 例全红）。逐项
	// 备份/恢复，只影响本测试进程。
	const hermeticEnvVars = [
		"PI_PROJECT_SWITCHER_TAB",
		"PI_PROJECT_SWITCHER_DOWNLINK",
		"PI_PROJECT_SWITCHER_POLICY",
		"PI_PROJECT_SWITCHER_KICKOFF",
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
		async mail(body) {
			writeMail(mailbox, body);
			await sleep(150); // poller interval is 40ms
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
		delete process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
		delete process.env[MAILBOX_DIR_ENV_VAR];
		delete process.env[MAILBOX_INTERVAL_ENV_VAR];
		for (const [k, v] of savedEnv) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
	if (failure) throw failure;
}

const questionFrom = (s: Steward, text: string, label = "api-abc", tabSessionId = s.tabId): Omit<Mail, "id"> => ({
	kind: "question",
	originSessionId: s.originId,
	from: { label, project: label.split("-")[0] },
	question: { text, tabSessionId },
	at: new Date().toISOString(),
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

test("question → card with triggerTurn:false, nothing injected, status bar armed", async () => {
	await withSteward(async (s) => {
		await s.mail(questionFrom(s, "A or B?"));

		const cards = s.sent.filter((m) => m.customType === MSG_QUESTION);
		assert.equal(cards.length, 1);
		assert.deepEqual(cards[0].options, { triggerTurn: false }, "must never steer the steward's running turn");
		assert.match(cards[0].content, /\[tab 提问 @1 · api-abc \(api\)\]/);
		assert.match(cards[0].content, /A or B\?/);
		assert.equal(cards[0].details?.n, 1);
		assert.equal(s.userMessages.length, 0, "a question must not inject anything into the LLM");
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@N 直回 tab（@1 api-abc）/);
	});
});

test("@N input answers the pending question: handled + ctl steer + receipt, zero LLM (v2: @N is the only way to a tab)", async () => {
	await withSteward(async (s) => {
		await s.mail(questionFrom(s, "A or B?"));

		// v2: plain input now goes to the origin (passthrough)
		assert.equal(await s.input("用 A，理由是运维熟"), undefined);
		assert.equal(s.steers.length, 0);

		// explicit @N routes to the tab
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

test("@me is stripped for the steward; plain input defaults to origin; @N targets explicitly (v2)", async () => {
	await withSteward(async (s) => {
		await s.mail(questionFrom(s, "first?"));
		await s.mail(questionFrom(s, "second?", "tts-9f8e", s.tab2Id));
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /2 条待答/);

		// v2: plain input goes to the steward (passthrough) even with pending questions
		assert.equal(await s.input("answer for newest"), undefined);
		// @me keeps the text for the steward, prefix stripped (transform, not handled)
		assert.deepEqual(await s.input("@me 顺便看下 CI"), { action: "transform", text: "顺便看下 CI" });
		// @N targets one question explicitly
		assert.deepEqual(await s.input("@2 answer for newest"), { action: "handled" });

		assert.equal(s.steers.length, 0);
		assert.equal(s.steers2.length, 1);
		assert.match(s.steers2[0], /answer for newest$/);
		assert.match(s.steers2[0], /回答你的问题「second\?」/);
	});
});

test("@N alone only switches the default target; unknown @N is a notice, never a passthrough", async () => {
	await withSteward(async (s) => {
		await s.mail(questionFrom(s, "first?"));
		await s.mail(questionFrom(s, "second?", "tts-9f8e", `${s.tabId}-2`));

		assert.deepEqual(await s.input("@1"), { action: "handled" });
		assert.equal(s.steers.length, 0, "selecting is not answering");
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@N 直回 tab（@1/);
		// v2: plain input never routes to a tab; explicit @1 does
		assert.equal(await s.input("now this goes nowhere"), undefined);
		assert.deepEqual(await s.input("@1 now this goes to the tab"), { action: "handled" });
		assert.match(s.steers[0], /now this goes to the tab$/);

		await s.mail(questionFrom(s, "third?", "tts-9f8e", s.tab2Id));
		assert.deepEqual(await s.input("@9 hello"), { action: "handled" });
		assert.equal(s.steers.length, 1, "an invalid target must not deliver anything");
		assert.match(s.notifications[s.notifications.length - 1] ?? "", /没有挂起的 @9/);
	});
});

test("extension-injected input is never intercepted (no self-delivery loop)", async () => {
	await withSteward(async (s) => {
		await s.mail(questionFrom(s, "A or B?"));
		// the same text would be consumed if a human typed it
		assert.equal(await s.input("用 A", "extension"), undefined);
		assert.equal(s.steers.length, 0);
		assert.equal(s.userMessages.length, 0);
	});
});

test("reports still flow as follow-up user messages (regression: report path intact)", async () => {
	await withSteward(async (s) => {
		await s.mail({
			originSessionId: s.originId,
			from: { label: "api-abc", project: "api" },
			report: "[RETURN REPORT | complete]\nOutcome: done",
			at: new Date().toISOString(),
		});
		assert.equal(s.userMessages.length, 1);
		assert.match(s.userMessages[0], /report from tab api-abc/);
		assert.match(s.userMessages[0], /"deliverAs":"followUp"/);
		assert.equal(s.sent.length, 0, "reports are not cards");
	});
});

test("tombstone card clears the dead tab's pending questions", async () => {
	await withSteward(async (s) => {
		await s.mail(questionFrom(s, "A or B?"));
		await s.mail({
			kind: "tombstone",
			originSessionId: s.originId,
			from: { label: "api-abc", project: "api" },
			tombstone: { sessionId: s.tabId, exitedAt: new Date().toISOString(), idleMinutes: 30 },
			at: new Date().toISOString(),
		});

		const cards = s.sent.filter((m) => m.customType === MSG_TOMBSTONE);
		assert.equal(cards.length, 1);
		assert.equal(cards[0].details?.droppedQuestions, 1);
		assert.match(cards[0].content, /带走 1 条未答问题/);
		assert.equal(s.statuses.get(STATUS_KEY), undefined, "no advertising for a dead tab");
		assert.equal(await s.input("hello"), undefined);
		assert.equal(s.steers.length, 0);
	});
});

test("answer to a dead tab is reported honestly and the question stays pending", async () => {
	await withSteward(async (s) => {
		await s.mail(questionFrom(s, "A or B?"));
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

test("delivery mail → direct card: full text in details, lean content, zero context injection", async () => {
	await withSteward(async (s) => {
		await s.mail(deliveryFrom(s, "结论", "任务完成，已提交。", { unclassified: true }));

		const cards = s.sent.filter((m) => m.customType === MSG_DELIVERY);
		assert.equal(cards.length, 1);
		assert.deepEqual(cards[0].options, { triggerTurn: false });
		// 上下文零占用：进上下文的 content 只有信封头一行
		assert.match(cards[0].content, /^\[tab 邮件 #1 · api-abc \(api\) · kind:结论 · 未分类/);
		assert.ok(!cards[0].content.includes("任务完成"), "原文不得进上下文");
		// 直通用户：原文在 details，渲染器拿得到
		assert.equal(cards[0].details?.text, "任务完成，已提交。");
		assert.equal(cards[0].details?.unclassified, true);
		assert.equal(s.userMessages.length, 0, "投递绝不直接注入 LLM 上下文");
	});
});

test("kind:提问 delivery arms the @N routing; plain input passes through", async () => {
	await withSteward(async (s) => {
		await s.mail(deliveryFrom(s, "提问", "staging 还是 prod？"));
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@N 直回 tab（@1 api-abc）/);

		assert.equal(await s.input("直接回管家"), undefined);
		assert.equal(s.steers.length, 0);
		assert.deepEqual(await s.input("@1 staging"), { action: "handled" });
		assert.match(s.steers[0], /staging$/);
	});
});

test("lazy injection: undigested deliveries ride along with the user's next message", async () => {
	await withSteward(async (s) => {
		await s.mail(deliveryFrom(s, "结论", "第一封结论"));
		await s.mail(deliveryFrom(s, "中间叙述", "进度叙述"));
		assert.equal(s.userMessages.length, 0, "到达时不注入（懒）");

		await s.input("管家你看下进度"); // passthrough：懒注入随行
		await sleep(20);
		assert.equal(s.userMessages.length, 1);
		assert.match(s.userMessages[0], /tab 邮件懒注入 · 2 封未消化/);
		assert.match(s.userMessages[0], /第一封结论/);
		assert.match(s.userMessages[0], /进度叙述/);

		// 已消化：下一次输入不再重复注入
		await s.input("再来一句");
		await sleep(20);
		assert.equal(s.userMessages.length, 1);
	});
});

test("lazy injection after direct talk: digest path (定稿⑤，机械拼)", async () => {
	await withSteward(async (s) => {
		await s.mail(deliveryFrom(s, "提问", "A or B?", { tabSessionId: s.tabId }));
		// 直接对话：@N 答复成功送达（tab 控制面真实在听）→ directTalk 标记
		assert.deepEqual(await s.input("@1 用 A"), { action: "handled" });
		await s.mail(deliveryFrom(s, "结论", "已按 A 执行", { tabSessionId: s.tabId }));

		await s.input("管家同步一下");
		await sleep(20);
		assert.equal(s.userMessages.length, 1);
		// 测试场无 tmux/registry → 拿不到 tab 会话文件，对账摘要诚实降级：
		// 取最后一封原文并标注不可得（buildReconciliationDigest 本体在
		// delivery.test.ts 单测覆盖，真机全回路见冒烟）。
		assert.match(s.userMessages[0], /对账摘要 api-abc \(api\) · 机械拼/);
		assert.match(s.userMessages[0], /会话文件不可得/);
		assert.match(s.userMessages[0], /已按 A 执行/);
		assert.ok(!s.userMessages[0].includes("A or B?"), "不再整段重投旧原文");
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
		await sleep(120); // poller interval 40ms
		assert.equal(s.userMessages.length, 2, "两封各注入一次");
		const joined = s.userMessages.join("\n");
		assert.match(joined, /\[downlink from dispatcher \/outer\] 追加任务：补测试/);
		assert.match(joined, /任务书原文/);
		assert.ok(!joined.includes("[downlink from dispatcher /outer] 任务书原文"), "任务书不加前缀");
		assert.equal(listDownlinksFor(s.mailbox, s.originId).length, 0, "消费即删");
	});
});

/* -------------------- stale ctx 回归（index.ts 系路径） -------------------- */

const STALE = "This extension ctx is stale after session replacement or reload.";

test("stale ctx 回归：answer 路径在 await 回程后触碰失效 pi/ctx 也不抛错（handled 照常返回）", async () => {
	let breakUi = false; // 模拟：answer 的 4s ctl 回程期间会话被替换，旧 ctx/pi 失效
	await withSteward(async (s) => {
		await s.mail({
			kind: "question",
			originSessionId: s.originId,
			from: { label: `tab-${rand()}`, project: "pps-smoke" },
			question: { text: "A or B?", tabSessionId: s.tabId },
			at: new Date().toISOString(),
		});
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
		// 先投一封 report：sendUserMessage 此时抛 stale（旧实现会在 poller tick 里反复炸）
		await s.mail({
			originSessionId: s.originId,
			from: { label: `tab-${rand()}`, project: "pps-smoke" },
			report: "[RETURN REPORT | complete] Outcome: ok",
			at: new Date().toISOString(),
		});
		// 紧接着的 question 必须照常处理（轮询器未被破坏、去重不误伤）
		await s.mail({
			kind: "question",
			originSessionId: s.originId,
			from: { label: `tab-${rand()}`, project: "pps-smoke" },
			question: { text: "still alive?", tabSessionId: s.tabId },
			at: new Date().toISOString(),
		});
		const card = s.sent.find((m) => m.customType === MSG_QUESTION && m.content.includes("still alive?"));
		assert.ok(card, "poller 必须在 stale 抛错后继续处理后续邮件");
		assert.ok(broke, "前提成立：sendUserMessage 确实抛过 stale");
	}, (api) => {
		const real = api.sendUserMessage as (c: string, o?: unknown) => void;
		api.sendUserMessage = (c: string, o?: unknown) => {
			if (typeof c === "string" && c.startsWith("[report from tab")) {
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

test("补录十七：delivery 卡片为结构化信封（3 行块：路由头 + 窗口/会话/相位/结算龄 + 轮/commit/ctx/序号/模型）", async () => {
	await withSteward(async (s) => {
		await s.mail(deliveryFrom(s, "结论", "结构化信封正文"));
		const card = s.sent.find((m) => m.customType === MSG_DELIVERY);
		assert.ok(card);
		const lines = String(card.content).split("\n");
		assert.equal(lines.length, 3, "正文完整：无截断行");
		assert.match(lines[0], /^\[tab 邮件 #\d+ · api-abc \(api\) · kind:结论 · 原文已直通用户\]$/);
		assert.match(lines[1], /窗口 — · 会话 pps-wire-tab-\S+ · 相位 — · 结算 \S+（龄 \S+）/);
		assert.match(lines[2], /轮 3 · commit — · ctx — · 第 1 封 · 模型 —/);
	});
});

test("补录十七：投递即入 §6 处置台账（待处置），SYSTEM_ROOT 下账本文件落盘", async () => {
	await withSteward(async (s) => {
		await s.mail(deliveryFrom(s, "结论", "入账正文"));
		const { readdirSync } = await import("node:fs");
		const dir = join(process.env.STATE_ROOT_ENV_VAR!, "delivery-ledger");
		assert.ok(readdirSync(dir).length >= 1, "账本文件已写");
		const raw = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), "utf8")) as {
			deliveries: Record<string, { id: string; tab: string; kind: string; disposition: string }>;
		};
		const recs = Object.values(raw.deliveries);
		assert.equal(recs.length, 1);
		assert.equal(recs[0].disposition, "待处置");
		assert.equal(recs[0].kind, "结论");
		assert.equal(recs[0].tab, "api-abc");
	});
});

test("补录十七（§8-4）：tombstone 走统一队列——delivery 信封触发自退管线 + 懒注入随车，不参与待答统计", async () => {
	await withSteward(async (s) => {
		// 先让 tab 留一条挂起问题
		await s.mail(questionFrom(s, "走前问一句"));
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /@N 直回 tab/);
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
		// 计入懒注入账：随下一条用户输入入上下文
		await s.input("管家看下自退通知");
		await sleep(20);
		assert.equal(s.userMessages.length, 1);
		assert.match(s.userMessages[0], /tab 自退 api-abc/);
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
