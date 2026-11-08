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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import createExtension from "../index.ts";
import { CtlServer } from "../ctl-socket.ts";
import { ctlSocketPath, snapshotPath, STATE_ROOT } from "../snapshot.ts";
import { MAILBOX_DIR_ENV_VAR, MAILBOX_INTERVAL_ENV_VAR, writeMail, type Mail } from "../mailbox.ts";
import { MSG_QUESTION, MSG_RELAY, MSG_TOMBSTONE, STATUS_KEY } from "../questions.ts";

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
		delete process.env[MAILBOX_DIR_ENV_VAR];
		delete process.env[MAILBOX_INTERVAL_ENV_VAR];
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
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /下一条 → @1 api-abc/);
	});
});

test("plain input answers the pending question: handled + ctl steer + receipt, zero LLM", async () => {
	await withSteward(async (s) => {
		await s.mail(questionFrom(s, "A or B?"));

		assert.deepEqual(await s.input("用 A，理由是运维熟"), { action: "handled" });
		assert.equal(s.steers.length, 1);
		assert.match(s.steers[0], /^\[steer from dispatcher /);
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

test("@me is stripped for the steward; @N targets one question; default is the newest", async () => {
	await withSteward(async (s) => {
		await s.mail(questionFrom(s, "first?"));
		await s.mail(questionFrom(s, "second?", "tts-9f8e", s.tab2Id));
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /2 条待答/);

		// default = newest (@2), which lives in the second tab
		assert.deepEqual(await s.input("answer for newest"), { action: "handled" });
		// @me keeps the text for the steward, prefix stripped (transform, not handled)
		assert.deepEqual(await s.input("@me 顺便看下 CI"), { action: "transform", text: "顺便看下 CI" });
		// @1 targets the older question explicitly
		assert.deepEqual(await s.input("@1 answer for first"), { action: "handled" });

		assert.equal(s.steers.length, 1);
		assert.match(s.steers[0], /answer for first$/);
		assert.equal(s.steers2.length, 1);
		assert.match(s.steers2[0], /answer for newest$/);
		assert.match(s.steers2[0], /回答你的问题「second\?」/);
		assert.equal(s.userMessages.length, 0);
	});
});

test("@N alone only switches the default target; unknown @N is a notice, never a passthrough", async () => {
	await withSteward(async (s) => {
		await s.mail(questionFrom(s, "first?"));
		await s.mail(questionFrom(s, "second?", "tts-9f8e", `${s.tabId}-2`));

		assert.deepEqual(await s.input("@1"), { action: "handled" });
		assert.equal(s.steers.length, 0, "selecting is not answering");
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /下一条 → @1/);
		assert.deepEqual(await s.input("now this goes to @1"), { action: "handled" });
		assert.match(s.steers[0], /now this goes to @1$/);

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

		assert.deepEqual(await s.input("用 A"), { action: "handled" });
		const receipts = s.sent.filter((m) => m.customType === MSG_RELAY);
		assert.equal(receipts.length, 1);
		assert.equal(receipts[0].details?.delivered, false);
		// still pending: the user can just resend the same sentence
		assert.match(s.statuses.get(STATUS_KEY) ?? "", /下一条 → @1/);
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
		const handled = await s.input("my answer is A"); // 触发 answer 路径：await 后触碰失效出口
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
