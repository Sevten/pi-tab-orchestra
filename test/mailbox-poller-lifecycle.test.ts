/**
 * 僵尸轮询器修复单（2026-11-21 03:25Z 真机实证）：reload 后邮箱轮询器僵尸化。
 *
 * 实证形态：session_shutdown(reason=reload) 停了 ctlServer/watchdog/idleTimer，
 * 唯独不停 startPolling 的轮询器 → 旧轮询器带失效 ctx 继续 tick，注入抛
 * "This extension ctx is stale after session replacement or reload"，route 信
 * 永不注入、文件消失且无 consume 事件。
 *
 * 验收四态（真实装配 createState + registerHandlers，小间隔轮询 + 真实定时器）：
 *  ① session_shutdown 停轮询（之后不再 tick）；
 *  ② session_start 重绑（旧 handle 停一次 + 新 handle 生效）；
 *  ③ 注入 stale 错误 → retry 事件 + 自毙（后续 tick 不再发生，文件保留）；
 *  ④ 正常路径回归：首启后恰好一个轮询器在跑。
 */
import { test, describe, after as afterAll } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const TMP = mkdtempSync(join(tmpdir(), "pps-poller-life-"));
const mailboxFor = (n: string) => {
	const d = join(TMP, `mailbox-${n}`);
	mkdirSync(d, { recursive: true });
	return d;
};

const SID = "0f0e0d0c-1111-2222-3333-444455556666";
const ENV_KEYS = [
	"PI_PPS_TEST",
	"PI_PROJECT_SWITCHER_TAB",
	"PI_PROJECT_SWITCHER_REGISTRY",
	"PI_PROJECT_SWITCHER_STATE_ROOT",
	"PI_PROJECT_SWITCHER_MAILBOX",
	"PI_PROJECT_SWITCHER_DOWNLINK",
	"PI_PROJECT_SWITCHER_MAILBOX_INTERVAL_MS",
	"PI_PROJECT_SWITCHER_DOWNLINK",
	"PI_PROJECT_SWITCHER_BOARD_DIR",
] as const;

const STALE_MSG = "This extension ctx is stale after session replacement or reload";
const INTERVAL_MS = 25;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** 轮询等待条件成立（轮询拍与 tick 同域；session_start 内部有同步重活会拖拍，固定 sleep 会漏拍）。 */
async function waitUntil(cond: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error(`waitUntil timeout after ${timeoutMs}ms`);
		await sleep(10);
	}
}

/** 真实装配（同 supervision-seat-gate.test.ts 的口径）。 */
async function assemble(poison?: boolean) {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const sent: string[] = [];
	// 会话条目落地仿真：appendEntry/sendUserMessage 都推进 entries，事务层的
	// landed/confirm 判据才有据可读（否则永远 awaiting-confirm，队列不消费）。
	const entries: unknown[] = [];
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
		sendUserMessage: (content: string) => {
			if (poison) throw new Error(STALE_MSG); // 僵尸 pi：写路径即抛 stale
			entries.push({ type: "message", message: { role: "user", content } });
			sent.push(content);
		},
		appendEntry(customType: string, data?: unknown) {
			if (poison) throw new Error(STALE_MSG);
			entries.push({ type: "custom", customType, data });
		},
		getAllTools: () => [],
	};
	const { createState } = await import("../context.ts");
	const { registerHandlers } = await import("../handlers.ts");
	const s = createState(api as never);
	registerHandlers(api as never, s);
	const mkCtx = (stale: boolean) => ({
		sessionManager: {
			getSessionId: () => SID,
			getSessionFile: () => `${TMP}/${SID}.jsonl`,
			getEntries: () => {
				if (stale) throw new Error(STALE_MSG);
				return entries;
			},
		},
		ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t } },
		isIdle: () => {
			if (stale) throw new Error(STALE_MSG);
			return true;
		},
		cwd: process.cwd(),
		mode: "rpc" as const,
		hasUI: false,
		abort() {},
		getContextUsage: () => ({ percent: 1 }),
		model: { id: "stub/model" },
		get modelRegistry() {
			return { getAll: () => [] };
		},
	});
	const fire = async (event: string, payload: unknown, stale = poison ?? false) => {
		let out: unknown;
		for (const h of handlers.get(event) ?? []) {
			try {
				const r = await h(payload, mkCtx(stale));
				if (r !== undefined) out = r;
			} catch (err) {
				out = err; // session_start 深处可能因 stale 抛——重绑发生在开头，先于这些抛点
			}
		}
		return out;
	};
	return { s, fire, sent, entries };
}

/** 给 s.mySessionId 对应会话投一条下行队列文件（writeDownlink 原语）。 */
async function seedDownlink(dir: string, text: string) {
	const { writeDownlink } = await import("../core/tab-env.ts");
	return writeDownlink(dir, {
		targetSessionId: SID,
		sender: { label: "t-poller", project: "/p" },
		text,
		at: new Date().toISOString(),
	});
}

const downlinkFiles = (dir: string) => readdirSync(dir).filter((n) => n.startsWith("dl-") && n.endsWith(".json"));

describe("僵尸轮询器修复（真实装配生命周期）", () => {
	test("① session_shutdown 停轮询：停后不再 tick（队列文件不再被动）", async () => {
		const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
		process.env.PI_PPS_TEST = "1"; // 测试隔离护栏：拒绝写生产状态根
		for (const k of ENV_KEYS) delete process.env[k];
		process.env.PI_PROJECT_SWITCHER_STATE_ROOT = join(TMP, "s1");
		const mailbox = mailboxFor("t1");
		process.env.PI_PROJECT_SWITCHER_MAILBOX = mailbox;
		process.env.PI_PROJECT_SWITCHER_MAILBOX_INTERVAL_MS = String(INTERVAL_MS);
		try {
			const { s, fire, entries: hEntries, sent } = await assemble();
			await fire("session_start", { type: "session_start", reason: "startup" }, false);
			assert.ok(s.mailboxPoll, "session_start 后轮询器在跑");
			const h = s.mailboxPoll!;
			let stopped = 0;
			const origStop = h.stop.bind(h);
			h.stop = () => {
				stopped++;
				origStop();
			};
			await fire("session_shutdown", { type: "session_shutdown", reason: "reload" });
			assert.equal(stopped, 1, "session_shutdown 调了一次 stop");
			assert.equal(s.mailboxPoll, null, "句柄已清");
			// 行为层：停后写一条下行，等 5 个周期，tick 不再跑（文件原封不动）
			await seedDownlink(mailbox, "post-shutdown-mail");
			await sleep(300); // 跨多个轮询拍（session_start 同步重活会拖拍）
			assert.equal(downlinkFiles(mailbox).length, 1, "停摆后无 tick：文件仍在（不被注入也不被删）");
			await fire("session_shutdown", { type: "session_shutdown", reason: "quit" }); // 全停常驻件（watchdog/snap/轮询器），不拖 runner
		} finally {
			for (const [k, v] of saved) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	test("② session_start 重绑：旧 handle 停一次、新 handle 生效", async () => {
		const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
		process.env.PI_PPS_TEST = "1"; // 测试隔离护栏：拒绝写生产状态根
		for (const k of ENV_KEYS) delete process.env[k];
		process.env.PI_PROJECT_SWITCHER_STATE_ROOT = join(TMP, "s2");
		const mailbox = mailboxFor("t2");
		process.env.PI_PROJECT_SWITCHER_MAILBOX = mailbox;
		process.env.PI_PROJECT_SWITCHER_MAILBOX_INTERVAL_MS = String(INTERVAL_MS);
		try {
			const { s, fire, entries: hEntries, sent } = await assemble();
			await fire("session_start", { type: "session_start", reason: "startup" }, false);
			assert.ok(s.mailboxPoll, "首启轮询器在跑");
			const h1 = s.mailboxPoll!;
			let stopped = 0;
			const origStop = h1.stop.bind(h1);
			h1.stop = () => {
				stopped++;
				origStop();
			};
			// reload：shutdown → session_start（同实例复活，ctx 换新）
			await fire("session_shutdown", { type: "session_shutdown", reason: "reload" });
			assert.equal(s.mailboxPoll, null, "shutdown 后句柄为空");
			await fire("session_start", { type: "session_start", reason: "reload" }, false);
			assert.ok(s.mailboxPoll && s.mailboxPoll !== h1, "重绑产出新 handle");
			assert.ok(stopped >= 1, "旧 handle 至少被停一次");
			// 新 handle 生效（行为层）：投一条下行，正常 ctx 下会被消费注入
			const { writeDownlink } = await import("../core/tab-env.ts");
			writeDownlink(mailbox, {
				targetSessionId: SID,
				sender: { label: "t-poller", project: "/p" },
				text: "rebind-check-mail",
				at: new Date().toISOString(),
			});
			await waitUntil(() => downlinkFiles(mailbox).length === 0, 2000);
			assert.equal(downlinkFiles(mailbox).length, 0, "重绑后的轮询器确实在跑（队列被排空）");
			await fire("session_shutdown", { type: "session_shutdown", reason: "quit" }); // 全停常驻件（watchdog/snap/轮询器），不拖 runner
		} finally {
			for (const [k, v] of saved) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	test("③ 注入 stale 错误 → retry 事件 + 自毙（后续 tick 不再发生，文件保留）", async () => {
		const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
		process.env.PI_PPS_TEST = "1"; // 测试隔离护栏：拒绝写生产状态根
		for (const k of ENV_KEYS) delete process.env[k];
		const evRoot = join(TMP, "s3");
		process.env.PI_PROJECT_SWITCHER_STATE_ROOT = evRoot;
		const mailbox = mailboxFor("t3");
		process.env.PI_PROJECT_SWITCHER_MAILBOX = mailbox;
		process.env.PI_PROJECT_SWITCHER_MAILBOX_INTERVAL_MS = String(INTERVAL_MS);
		try {
			const { s, fire } = await assemble(true /* poison：pi 写路径与 ctx 读路径全抛 stale */);
			await fire("session_start", { type: "session_start", reason: "startup" });
			assert.ok(s.mailboxPoll, "僵尸装配下轮询器在跑");
			const dl = await seedDownlink(mailbox, "route-letter-2b299675");
			await waitUntil(() => s.mailboxPoll === null, 2000); // 一次 tick 即自毙（拖拍容忍）
			assert.equal(s.mailboxPoll, null, "stale 注入失败 → 轮询器自毙（句柄清空）");
			assert.ok(existsSync(join(mailbox, `dl-${dl.id}.json`)), "文件保留（不吞账），待复活实例接管");
			// 后续 tick 不再发生：再等数个周期，无新 retry 事件落盘
			const countRetry = () => {
				// 事件按项目 slug 落 events/<slug>/events.jsonl：全 evRoot 扫
				let n = 0;
				const eventsDir = join(evRoot, "events");
				if (existsSync(eventsDir)) {
					for (const sub of readdirSync(eventsDir)) {
						const f = join(eventsDir, sub, "events.jsonl");
						if (existsSync(f)) n += readLines(f).filter((l) => l.includes('"subtype":"retry"') && l.includes("stale")).length;
					}
				}
				const f = join(evRoot, "events.jsonl");
				if (existsSync(f)) n += readLines(f).filter((l) => l.includes('"subtype":"retry"') && l.includes("stale")).length;
				return n;
			};
			const n1 = countRetry();
			assert.ok(n1 >= 1, "自毙当拍已落 retry 事件（error 含 stale 特征）");
			await sleep(400); // 跨多拍：僵尸已毙，不得有新 tick 叠加 retry
			assert.equal(downlinkFiles(mailbox).length, 1, "文件仍保留（不吞账）");
			assert.equal(countRetry(), n1, "自毙后无后续 tick（不再叠加 retry）");
			await fire("session_shutdown", { type: "session_shutdown", reason: "quit" }); // 全停常驻件（watchdog/snap/轮询器），不拖 runner
		} finally {
			for (const [k, v] of saved) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	test("④ 正常路径回归：首启后恰好一个轮询器在跑，收信正常", async () => {
		const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
		process.env.PI_PPS_TEST = "1"; // 测试隔离护栏：拒绝写生产状态根
		for (const k of ENV_KEYS) delete process.env[k];
		process.env.PI_PROJECT_SWITCHER_STATE_ROOT = join(TMP, "s4");
		const mailbox = mailboxFor("t4");
		process.env.PI_PROJECT_SWITCHER_MAILBOX = mailbox;
		process.env.PI_PROJECT_SWITCHER_MAILBOX_INTERVAL_MS = String(INTERVAL_MS);
		try {
			const { s, fire, entries: hEntries, sent } = await assemble();
			assert.ok(s.mailboxPoll, "注册即首启（旧版行为保留）");
			const h1 = s.mailboxPoll!;
			await fire("session_start", { type: "session_start", reason: "startup" }, false);
			assert.ok(s.mailboxPoll && s.mailboxPoll !== h1, "session_start 重绑换新（首启也走重绑，始终只有一个活跃）");
			// 恰好一个：句柄单对象；行为层收信一轮即排空（无重复注入）
			const { writeDownlink } = await import("../core/tab-env.ts");
			writeDownlink(mailbox, {
				targetSessionId: SID,
				sender: { label: "t-poller", project: "/p" },
				text: "normal-path-mail",
				at: new Date().toISOString(),
			});
			await waitUntil(() => downlinkFiles(mailbox).length === 0, 2000);
			assert.equal(downlinkFiles(mailbox).length, 0, "正常路径：队列被正常消费");
			await fire("session_shutdown", { type: "session_shutdown", reason: "quit" }); // 全停常驻件（watchdog/snap/轮询器），不拖 runner
		} finally {
			for (const [k, v] of saved) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});
});

function readLines(f: string): string[] {
	return readFileSync(f, "utf8").split("\n").filter(Boolean);
}

test.after?.(() => rmSync(TMP, { recursive: true, force: true }));
