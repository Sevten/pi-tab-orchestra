/**
 * revoke — 下行消息作废（dispatch-revoke 单，2026-11-24）。
 *
 * 覆盖：
 * - 未消费撤回（物理移除断言：队列零残留）+ worker claim 路径零感知
 *   （listDownlinksFor/takeDownlink 取不到）；
 * - 已消费作废通知（[revoke] 前缀 downlink 入队，原消息不动）；
 * - 幂等（重复 revoke 同一 id = no-op，无副作用）；
 * - 事件投影联动（revoke 事件 → 出 N 配对销账）；
 * - 决策纯函数三时态（unknown-id / 缺省最新 / 队列空报错）。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";

import { writeDownlink, listDownlinksFor, takeDownlink, discardDownlink, type DownlinkEnvelope } from "../delivery/downlink.ts";
import {
	planRevoke,
	executeRevoke,
	formatRevokeNotice,
	revokeResultText,
	planDownlinkQuery,
	formatDownlinkQueryText,
} from "../delivery/revoke.ts";
import { foldProjection, type TabEvent } from "../domain/projection.ts";

const TEST_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-revoke-state-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = TEST_STATE_ROOT;
process.env.PI_PPS_EVENTS_PROJECT = process.env.PI_PPS_EVENTS_PROJECT ?? "test-junk";
after(() => rmSync(TEST_STATE_ROOT, { recursive: true, force: true }));

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-revoke-"));
}

const SENDER = { label: "pm", project: "/p" };

const ev = (over: Partial<TabEvent>): TabEvent =>
	({ v: 1, id: `ev-${Math.random().toString(36).slice(2)}`, at: "2026-11-24T10:00:00.000Z", ...over } as TabEvent);

function dl(dir: string, sessionId: string, text = "task body", task = false): DownlinkEnvelope {
	return writeDownlink(dir, { targetSessionId: sessionId, sender: SENDER, text, at: new Date().toISOString(), ...(task ? { task: true } : {}) });
}

test("未消费撤回：队列条目物理移除，worker claim 路径零感知", () => {
	const dir = tempDir();
	try {
		const a = dl(dir, "tab-1", "first");
		const b = dl(dir, "tab-1", "second");
		assert.equal(listDownlinksFor(dir, "tab-1").length, 2);
		const decision = planRevoke({ pending: listDownlinksFor(dir, "tab-1"), events: [] });
		assert.ok(decision.ok && decision.outcome === "unconsumed");
		assert.equal(decision.downlinkId, b.id, "缺省 = 最新一条未消费");
		const exec = executeRevoke({ dir, sessionId: "tab-1", decision, sender: SENDER });
		assert.equal(exec.outcome, "unconsumed");
		// 物理移除断言：被撤回条目（最新 b）文件不存在；worker claim 路径零感知
		assert.equal(listDownlinksFor(dir, "tab-1").length, 1, "仅剩未撤回的 a");
		assert.ok(!existsSync(join(dir, `dl-${b.id}.json`)), "被撤回条目（最新 b）已物理移除");
		assert.ok(existsSync(join(dir, `dl-${a.id}.json`)), "未撤回条目仍在");
		// worker claim 路径零感知：takeDownlink 取不到该 id；claim 扫描只见 a
		assert.equal(takeDownlink(dir, a.id)!.text, "first");
		assert.equal(takeDownlink(dir, a.id), null, "恰好一次");
		assert.ok(!listDownlinksFor(dir, "tab-1").some((d) => d.id === b.id));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("已消费作废：[revoke] 通知入队，原消息不被动（append-only）", () => {
	const dir = tempDir();
	try {
		const d = dl(dir, "tab-2", "consumed body");
		// 模拟已消费：takeDownlink 取走（消费即删）+ consume 事件
		const taken = takeDownlink(dir, d.id);
		assert.ok(taken);
		const events = [ev({ type: "downlink", sessionId: "tab-2", downlinkId: d.id }), ev({ type: "consume", sessionId: "tab-2", messageId: d.id })];
		const decision = planRevoke({
			pending: listDownlinksFor(dir, "tab-2"),
			events,
			deliveryId: d.id,
		});
		assert.ok(decision.ok && decision.outcome === "notified");
		const exec = executeRevoke({ dir, sessionId: "tab-2", decision, sender: SENDER, reason: "方案改了" });
		assert.equal(exec.outcome, "notified");
		assert.ok(exec.notice, "通知信封入队");
		assert.ok(exec.notice.text.startsWith("[revoke]"), "通知带 [revoke] 前缀");
		assert.ok(exec.notice.text.includes(d.id) && exec.notice.text.includes("方案改了"));
		// 通知可达：worker 下一次 claim 会收到（普通 downlink）
		const claimed = takeDownlink(dir, exec.notice.id);
		assert.ok(claimed && claimed.text.includes("[revoke]"));
		// 原消息不可复原也不需要：队列里没有它的残留文件
		assert.ok(!existsSync(join(dir, `dl-${d.id}.json`)));
		// 已消费分支回执三型化逐字断言（revoke-copy-triage 单，2026-11-28）
		const consumedCopy = revokeResultText(exec, { label: "t" });
		assert.ok(
			consumedCopy.includes(
				"已消费，无法物理撤回。[revoke] 通知已入队（仅供参考，工人自行解读，不构成停止指令）。下一步按意图选择：①停止工人 → tab_steer「停止当前工作」或 tab_abort；②改指令 → tab_message 派替换任务书（不要指望 revoke）；③仅撤销未消费消息 → 已不可能，无需动作。",
			),
			"已消费回执逐字三型",
		);
		assert.ok(consumedCopy.includes("tab_steer") && consumedCopy.includes("替换任务书"), "含工具名与替换任务书字样");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("幂等：同一 downlinkId 重复 revoke = no-op，无副作用", () => {
	const dir = tempDir();
	try {
		const d = dl(dir, "tab-3");
		// 模拟上一拍已撤回：队列条目已移除 + revoke 事件已落
		discardDownlink(dir, d.id);
		const rev = ev({ type: "revoke", sessionId: "tab-3", downlinkId: d.id });
		const decision = planRevoke({ pending: listDownlinksFor(dir, "tab-3"), events: [rev], deliveryId: d.id });
		assert.ok(decision.ok && decision.idempotent);
		const exec = executeRevoke({ dir, sessionId: "tab-3", decision, sender: SENDER });
		assert.equal(exec.outcome, "notified", "幂等沿用原 outcome，不再产生副作用");
		assert.equal(exec.notice, undefined, "不重复入队通知");
		assert.equal(listDownlinksFor(dir, "tab-3").length, 0, "未消费撤回后队列零残留");
		// 文案口径：idempotent 标记由工具层传入
		assert.ok(revokeResultText(exec, { label: "t", idempotent: true }).startsWith("(no-op; already revoked)"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("决策纯函数：unknown-id 报错（含 steer 引导）/ 队列空报错分型（已消费 vs 无记录）", () => {
	const dir = tempDir();
	try {
		const d = dl(dir, "tab-4");
		// unknown id：保持原报错 + steer 不经队列索引的下一步引导
		const bad = planRevoke({ pending: listDownlinksFor(dir, "tab-4"), events: [], deliveryId: "nope" });
		assert.ok(!bad.ok && bad.error!.includes("no downlink with id nope"));
		assert.ok(
			bad.error!.includes("若为 tab_steer 注入的消息，其不经下行队列索引，无法通过本工具撤回——请直接派发替换任务书"),
			"unknown id 报错附 steer 引导句",
		);
		// 队列空 + 完全无下行记录：如实说无记录
		takeDownlink(dir, d.id);
		const empty = planRevoke({ pending: listDownlinksFor(dir, "tab-4"), events: [] });
		assert.ok(!empty.ok && empty.error!.startsWith("该 tab 无下行记录"), "完全无下行记录 → 分型②");
		// 队列空但有 downlink 事件（最新任务书已消费注入）→ 分型①引导通知路径
		const consumedQueue = planRevoke({
			pending: listDownlinksFor(dir, "tab-4"),
			events: [ev({ type: "downlink", sessionId: "tab-4", downlinkId: d.id })],
		});
		assert.ok(
			!consumedQueue.ok &&
				consumedQueue.error ===
					"该 tab 无未消费下行（最新任务书已消费注入），物理撤回不可用。下一步：如需作废已注入消息请传 deliveryId 发 [revoke] 通知（不构成停止指令；要停工请用 tab_steer/tab_abort），或先 query:true 查下行三态清单",
			"队列空但已消费 → 分型①逐字",
		);
		// 队列空但事件里有 downlink（已消费）：显式 deliveryId → notified
		const consumed = planRevoke({
			pending: listDownlinksFor(dir, "tab-4"),
			events: [ev({ type: "downlink", sessionId: "tab-4", downlinkId: d.id })],
			deliveryId: d.id,
		});
		assert.ok(consumed.ok && consumed.outcome === "notified");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------- query 只读模式（revoke-query-mode 单，2026-11-27） ----------------

test("query 三态清单：pending / consumed / revoked 各至少一条，判定链正确", () => {
	const dir = tempDir();
	const root = mkdtempSync(join(tmpdir(), "pps-revoke-query-events-"));
	try {
		const p1 = dl(dir, "tab-q", "queued one");
		const p2 = dl(dir, "tab-q", "queued two", true);
		const c1 = dl(dir, "tab-q", "already consumed body");
		takeDownlink(dir, c1.id); // 已消费（消费即删）
		const r1 = dl(dir, "tab-q", "revoked earlier");
		discardDownlink(dir, r1.id);
		const events = [
			ev({ type: "downlink", sessionId: "tab-q", downlinkId: c1.id, task: true }),
			ev({ type: "downlink", sessionId: "tab-q", downlinkId: r1.id }),
			ev({ type: "revoke", sessionId: "tab-q", downlinkId: r1.id, outcome: "unconsumed", reason: "写错单" }),
			ev({ type: "downlink", sessionId: "tab-OTHER", downlinkId: "dl-other" }),
		];
		const q = planDownlinkQuery({ sessionId: "tab-q", pending: listDownlinksFor(dir, "tab-q"), events });
		assert.equal(q.pending.length, 2, "排队中 2 条");
		assert.equal(q.pending[0]!.id, p1.id, "队列序");
		assert.equal(q.pending[1]!.task, true, "任务书标记");
		assert.equal(q.consumed.length, 1, "已消费 1 条（其余 pending 不算）");
		assert.equal(q.consumed[0]!.id, c1.id);
		assert.equal(q.consumed[0]!.task, true);
		assert.equal(q.revoked.length, 1, "已撤回 1 条");
		assert.equal(q.revoked[0]!.id, r1.id);
		assert.equal(q.revoked[0]!.reason, "写错单");
		// 跨会话事件不误吸
		assert.ok(!q.consumed.some((c) => c.id === "dl-other"), "他会话 downlink 不入本会话清单");
		// 文案形态：三态头 + 提示行
		const text = formatDownlinkQueryText(q, "tab-q");
		assert.ok(text.includes("排队中 2 条") && text.includes("已消费（最近 1 条）") && text.includes("已撤回 1 条"));
		assert.ok(text.includes("零副作用") && text.includes("派替换任务书"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
});

test("query 摘要还原：bodyRef blob 还原为首行 ≤40 字摘要（blobRead 注入）", () => {
	const events = [
		ev({ type: "downlink", sessionId: "s", downlinkId: "dl-1", bodyRef: "ref-abc" }),
	];
	const q = planDownlinkQuery({
		sessionId: "s",
		pending: [],
		events,
		blobRoot: "/tmp/x",
		blobRead: () => `${"x".repeat(45)}\nsecond line`,
	});
	assert.equal(q.consumed.length, 1);
	assert.equal(q.consumed[0]!.summary, `${"x".repeat(40)}…`, "首行截断 40 字");
	// blob 读失败 → 摘要缺省（宁缺勿假）
	const q2 = planDownlinkQuery({ sessionId: "s", pending: [], events, blobRoot: "/tmp/x", blobRead: () => { throw new Error("boom"); } });
	assert.equal(q2.consumed[0]!.summary, undefined);
	// 无 blobRoot → 不做还原
	const q3 = planDownlinkQuery({ sessionId: "s", pending: [], events });
	assert.equal(q3.consumed[0]!.summary, undefined);
});

test("query 零副作用：调后队列文件与事件流逐字节不变", () => {
	const dir = tempDir();
	const root = mkdtempSync(join(tmpdir(), "pps-revoke-query-side-"));
	const eventsFile = join(root, "events.jsonl");
	try {
		const d1 = dl(dir, "tab-z", "kept one");
		const d2 = dl(dir, "tab-z", "kept two");
		writeFileSync(eventsFile, "v1 line\n", "utf8");
		const queueBefore = readdirSync(dir).sort().map((n) => readFileSync(join(dir, n))).join("\u0000");
		const eventsBefore = readFileSync(eventsFile, "utf8");
		const q = planDownlinkQuery({ sessionId: "tab-z", pending: listDownlinksFor(dir, "tab-z"), events: [] });
		assert.equal(q.pending.length, 2);
		// 逐字节不变断言：队列文件 + 事件流
		const queueAfter = readdirSync(dir).sort().map((n) => readFileSync(join(dir, n))).join("\u0000");
		assert.equal(queueAfter, queueBefore, "队列文件逐字节不变");
		assert.equal(readFileSync(eventsFile, "utf8"), eventsBefore, "事件流逐字节不变");
		void d1;
		void d2;
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
});

test("query consumedLimit：默认 5 条窗口，超量取最新 K 条", () => {
	const events: TabEvent[] = [];
	for (let i = 0; i < 8; i++) {
		events.push(ev({ type: "downlink", sessionId: "s", downlinkId: `dl-c${i}`, at: `2026-11-24T10:0${i}:00.000Z` }));
	}
	const q = planDownlinkQuery({ sessionId: "s", pending: [], events });
	assert.equal(q.consumed.length, 5, "默认窗口 5");
	assert.equal(q.consumed[0]!.id, "dl-c3", "取最新（丢弃最旧 3 条）");
	assert.equal(q.consumed[4]!.id, "dl-c7");
	const q2 = planDownlinkQuery({ sessionId: "s", pending: [], events, consumedLimit: 2 });
	assert.equal(q2.consumed.length, 2);
	assert.equal(q2.consumed[0]!.id, "dl-c6");
});

test("sessionId 过滤：planRevoke 幂等/分型判定不跨会话误吸", () => {
	const dir = tempDir();
	try {
		const d = dl(dir, "tab-s", "mine");
		// 他会话的 revoke 事件不应让本会话的 pending 判成幂等
		const decision = planRevoke({
			pending: listDownlinksFor(dir, "tab-s"),
			events: [ev({ type: "revoke", sessionId: "tab-OTHER", downlinkId: d.id })],
			sessionId: "tab-s",
		});
		assert.ok(decision.ok && decision.outcome === "unconsumed" && !decision.idempotent, "他会话 revoke 不影响本会话");
		// 本会话 revoke 事件 + sessionId 过滤 → 幂等
		const decision2 = planRevoke({
			pending: [],
			events: [
				ev({ type: "downlink", sessionId: "tab-s", downlinkId: d.id }),
				ev({ type: "revoke", sessionId: "tab-s", downlinkId: d.id }),
			],
			sessionId: "tab-s",
			deliveryId: d.id,
		});
		assert.ok(decision2.ok && decision2.idempotent);
		// 他会话的 downlink 事件不应触发本会话「已消费」分型
		const decision3 = planRevoke({
			pending: [],
			events: [ev({ type: "downlink", sessionId: "tab-OTHER", downlinkId: "dl-x" })],
			sessionId: "tab-s",
		});
		assert.ok(!decision3.ok && decision3.error!.startsWith("该 tab 无下行记录"), "他会话事件不进本会话分型");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("投影联动：revoke 事件配对销账出 N（outstandingDownlink 归零）", () => {
	const p = foldProjection([
		ev({ type: "spawn", tab: "w", sessionId: "tab-5" }),
		ev({ type: "downlink", sessionId: "tab-5", downlinkId: "dl-x", at: "2026-11-24T10:00:00.000Z" }),
		ev({ type: "revoke", sessionId: "tab-5", downlinkId: "dl-x", at: "2026-11-24T10:01:00.000Z" }),
	]);
	const row = [...p.tabs.values()][0]!;
	assert.equal(row.outstandingDownlink, 0, "未消费作废按配对销账");
	assert.equal(row.downlinkCount, 1, "发出计数保留（账面留痕）");
	// 对照：未作废的下行仍计出 N
	const p2 = foldProjection([
		ev({ type: "spawn", tab: "w", sessionId: "tab-6" }),
		ev({ type: "downlink", sessionId: "tab-6", downlinkId: "dl-y", at: "2026-11-24T10:00:00.000Z" }),
	]);
	assert.equal([...p2.tabs.values()][0]!.outstandingDownlink, 1);
});

test("[revoke] 通知正文：带 id、reason 与半成品处置指引", () => {
	const t = formatRevokeNotice("dl-z", "写错单");
	assert.ok(t.includes("dl-z") && t.includes("写错单") && t.includes("[revoke]"));
	assert.ok(t.includes("残留报告"), "处置指引在场");
	const t2 = formatRevokeNotice("dl-z");
	assert.ok(t2.includes("dl-z"));
});

test("工具接线：tab_revoke query:true → 三态清单回执，且零副作用（队列与事件流不变）", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-revoke-tool-"));
	const regFile = join(root, "tabs.json");
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = join(root, "state");
	mkdirSync(join(root, "state", "events", "test-events"), { recursive: true });
	mkdirSync(join(root, "mailbox"), { recursive: true });
	try {
		const { openRegistry } = await import("../domain/registry.ts");
		const { appendEvent } = await import("../core/events.ts");
		openRegistry().upsert({
			windowId: "@930", label: "worker-q", project: process.cwd(),
			sessionFile: "/x/2026-11-27T00-00-00Z_01a1ffff-aaaa-4bbb-8ccc-ddddeeeeff01.jsonl",
			sessionId: "01a1ffff-aaaa-4bbb-8ccc-ddddeeeeff01", createdAt: new Date().toISOString(),
		});
		const sid = "01a1ffff-aaaa-4bbb-8ccc-ddddeeeeff01";
		// 一条已消费（downlink 事件在）+ 一条已撤回（revoke 事件在）
		appendEvent(join(root, "state", "events", "test-events"), { type: "downlink", sessionId: sid, downlinkId: "dl-consumed-1" });
		appendEvent(join(root, "state", "events", "test-events"), { type: "downlink", sessionId: sid, downlinkId: "dl-revoked-1" });
		appendEvent(join(root, "state", "events", "test-events"), { type: "revoke", sessionId: sid, downlinkId: "dl-revoked-1", outcome: "unconsumed" });
		// 队列里一条未消费
		const pendingDl = dl(join(root, "mailbox"), sid, "still queued");
		const eventsFile = join(root, "state", "events", "test-events", "events.jsonl");
		const queueBefore = readdirSync(join(root, "mailbox")).sort().join(",");
		const eventsBefore = readFileSync(eventsFile, "utf8");

		const tools = new Map<string, { execute: (...a: never[]) => Promise<unknown> }>();
		const { registerCommunicationTools } = await import("../tools/communication.ts");
		const api = { registerTool(t: { name: string; execute: (...a: never[]) => Promise<unknown> }) { tools.set(t.name, t); } };
		const fakeState = { mailboxDir: join(root, "mailbox"), mySessionId: "origin-x", tmux: { listWindows: async () => [{ windowId: "@930", paneId: "p930", index: 7, name: "worker-q", dead: false, active: false, currentCommand: "pi", currentPath: process.cwd() }] } };
		(registerCommunicationTools as unknown as (pi: unknown, s: unknown) => void)(api, fakeState);
		const run = async (params: Record<string, unknown>) => {
			// CI 密封（2026-12-02）：工具入口守卫 insideTmux() 读进程级 TMUX env——CI runner
			// 不在 tmux 内恒拒。用例考的是 tab_revoke 本体逻辑不是 tmux 门槛（门槛另有
			// 专项）。测试面注入 scoped env（fixture 化本机在册状态），用后逐字段恢复。
			const savedTmux = process.env.TMUX;
			const savedPane = process.env.TMUX_PANE;
			process.env.TMUX = process.env.TMUX ?? "pps-test-fake";
			process.env.TMUX_PANE = process.env.TMUX_PANE ?? "%930";
			try {
				const res = (await tools.get("tab_revoke")!.execute("t" as never, params as never, undefined as never, undefined as never, {} as never)) as { content?: Array<{ text?: string }> };
				return (res.content ?? []).map((c) => c.text ?? "").join("\n");
			} finally {
				if (savedTmux === undefined) delete process.env.TMUX; else process.env.TMUX = savedTmux;
				if (savedPane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = savedPane;
			}
		};
		const out = await run({ tab: "worker-q", query: true });
		assert.match(out, /下行三态清单（worker-q/);
		assert.match(out, /排队中 1 条/);
		assert.match(out, new RegExp(pendingDl.id));
		assert.match(out, /已消费（最近 1 条）/);
		assert.match(out, /dl-consumed-1/);
		assert.match(out, /已撤回 1 条/);
		assert.match(out, /dl-revoked-1/);
		// 零副作用：队列文件集与事件流逐字节不变
		assert.equal(readdirSync(join(root, "mailbox")).sort().join(","), queueBefore);
		assert.equal(readFileSync(eventsFile, "utf8"), eventsBefore);
		// 对照：无 query 的缺省 revoke 仍物理撤回最新未消费
		const out2 = await run({ tab: "worker-q" });
		assert.match(out2, /Revoked/);
		assert.equal(listDownlinksFor(join(root, "mailbox"), sid).length, 0, "缺省 revoke 物理移除");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(root, { recursive: true, force: true });
	}
});

/* ---------- revoke 第四态修复单（2026-12-07）：回执诚实口径反向锁 ---------- */

test("第四态回执：cleared+未注入 → fully-retracted（零感知措辞）；已注入未 landed / unreachable / unknown → partially-retracted，绝不说零感知", () => {
	// 自带状态根：上游「工具接线」用例的 finally 会删 PI_TAB_ORCHESTRA_STATE_ROOT，
	// 本用例不能依赖模块级 TEST_STATE_ROOT（dl() 落事件须有隔离根）。
	const stateRoot = mkdtempSync(join(tmpdir(), "pps-revoke-4s-state-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = stateRoot;
	const dir = tempDir();
	try {
		const d = dl(dir, "tab-4s");
		const decision = planRevoke({ pending: listDownlinksFor(dir, "tab-4s"), events: [] });
		assert.ok(decision.ok && decision.outcome === "unconsumed");
		// cleared：会话侧 dl-revoke 标记确认 → 才允许说 fully-retracted + 零感知
		const full = executeRevoke({ dir, sessionId: "tab-4s", decision, sender: SENDER, sessionCopy: "cleared" });
		const fullText = revokeResultText(full, { label: "t" });
		assert.ok(fullText.includes("fully-retracted"), "cleared → fully-retracted");
		assert.ok(fullText.includes("zero perception"), "cleared 才允许零感知措辞");
		// unreachable：tab 控制面打不通 → partially-retracted，活副本警示在场
		const partial = executeRevoke({ dir, sessionId: "tab-4s", decision, sender: SENDER, sessionCopy: "unreachable" });
		const partialText = revokeResultText(partial, { label: "t" });
		assert.ok(partialText.includes("partially-retracted"), "unreachable → partially-retracted");
		assert.ok(partialText.includes("NOT guaranteed"), "明说零感知不保证");
		assert.ok(!partialText.includes("fully-retracted"), "绝不谎称 fully");
		// unknown：未知结局同样 partially
		const unk = executeRevoke({ dir, sessionId: "tab-4s", decision, sender: SENDER, sessionCopy: "unknown" });
		assert.ok(revokeResultText(unk, { label: "t" }).includes("partially-retracted"));
		// 未尝试收口（sessionCopy 缺省）按 unknown 口径如实报
		const none = executeRevoke({ dir, sessionId: "tab-4s", decision, sender: SENDER });
		assert.ok(revokeResultText(none, { label: "t" }).includes("partially-retracted"));
		// 病灶核心锁（revoke 第四态修复单）：已注入未 landed——即使会话标记 cleared
		// 也只能说 partially-retracted（pi 无选择性清队列的 API，副本可能仍落地）。
		// 新下行（d.id 在本用例前半段已撤回，幂等短路）：
		const dlInj = dl(dir, "tab-4s");
		const dlNever = dl(dir, "tab-4s");
		const injDecision = planRevoke({
			pending: listDownlinksFor(dir, "tab-4s"),
			events: [ev({ type: "downlink", sessionId: "tab-4s", downlinkId: dlInj.id })],
			deliveryId: dlInj.id,
		});
		assert.ok(injDecision.ok && injDecision.outcome === "unconsumed" && injDecision.injected === true, "downlink 事件在 → injected=true");
		const injDecision2 = planRevoke({ pending: listDownlinksFor(dir, "tab-4s"), events: [], deliveryId: dlNever.id });
		assert.ok(injDecision2.ok && injDecision2.injected === false, "无 downlink 事件 → injected=false");
		const inj = executeRevoke({ dir, sessionId: "tab-4s", decision: injDecision, sender: SENDER, sessionCopy: "cleared" });
		const injText = revokeResultText(inj, { label: "t" });
		assert.ok(injText.includes("partially-retracted"), "已注入未 landed → partially-retracted（即使标记 cleared）");
		assert.ok(!injText.includes("fully-retracted"), "绝不谎称 fully");
		assert.ok(injText.includes("delivered-and-voided"), "明说副本将落地：按 delivered-and-voided 处置");
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(stateRoot, { recursive: true, force: true });
	}
});
