/**
 * downlink 注入事务化单测（2026-11-20 事故单）。
 *
 * 验收映射：
 *   ① 注入确认成功才删（确认失败文件保留）→ tx-consume-retained / tx-confirm-deletes
 *   ② compaction 模拟（pending 存在、entries 无记录）→ 重注入幂等 → tx-compaction-reinject
 *   ③ consume/retry 事件断言 → tx-events
 *   ④ §2.1「恰好一次」→「恰好一次落地」回归（poll 层）→ tx-exactly-once-landed
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir, tmpdir as stateTmpdir } from "node:os";
import { mkdtempSync as mkStateTmp, rmSync as rmState } from "node:fs";
import { join } from "node:path";
import { test, after as afterAll } from "node:test";
import { writeDownlink, listDownlinksFor } from "../delivery/downlink.ts";
import { startPolling } from "../delivery/mailbox.ts";
import {
	processDownlinkTx,
	downlinkAlreadyInjected,
	reconcilePendingMarkers,
	messageTextInEntries,
	collectConfirmedIds,
	DL_PENDING_ENTRY,
	DL_CONFIRM_ENTRY,
	DL_REVOKE_ENTRY,
	downlinkInjectionState,
	makeTestMarkerSink,
	type EntryLike,
} from "../delivery/downlink-transaction.ts";

// 事件写路径须有显式状态根（测试绝不写生产根），同 downlink.test.ts 口径。
const TEST_STATE_ROOT = mkStateTmp(join(stateTmpdir(), "pps-dl-tx-state-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = TEST_STATE_ROOT;
process.env.PI_PPS_EVENTS_PROJECT = process.env.PI_PPS_EVENTS_PROJECT ?? "test-junk";
afterAll(() => rmState(TEST_STATE_ROOT, { recursive: true, force: true }));

const FROM = { label: "origin", project: "/p", sessionId: "origin-session" };

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-dl-tx-"));
}

/** 组装最小事务环境：可注入注入器失败、可控 entries。 */
function makeEnv(entries: EntryLike[], injectError?: Error) {
	const events: Record<string, unknown>[] = [];
	// 标记条目写进同一 entries 数组（模拟 pi.appendEntry 落会话）。
	const sink = makeTestMarkerSink();
	sink.entries.push(...entries);
	let injectCount = 0;
	return {
		entries: sink.entries,
		events,
		sink,
		injectCount: () => injectCount,
		opts: {
			getEntries: () => sink.entries,
			inject: () => {
				if (injectError) throw injectError;
				injectCount++;
			},
			appendPending: (id: string, text?: string) => sink.pi.appendEntry(DL_PENDING_ENTRY, { downlinkId: id, at: new Date().toISOString(), ...(text ? { text } : {}) }),
			appendConfirm: (id: string) => sink.pi.appendEntry(DL_CONFIRM_ENTRY, { downlinkId: id, at: new Date().toISOString() }),
			discard: () => {}, // 删除由 poll 层做（同生产）
			pending: () => true,
			emit: (ev: Record<string, unknown>) => events.push(ev),
		},
	};
}

const DL = { kind: "downlink", targetSessionId: "tab-s", sender: FROM, text: "事务化任务书正文", at: "t" } as const;

test("tx-confirm-deletes ①注入确认成功才删：landed（entries 有正文）→ consumed + confirm + consume 事件", () => {
	const entries: EntryLike[] = [
		{ type: "message", message: { role: "user", content: "[downlink from dispatcher /p] 事务化任务书正文" } },
	];
	const { opts, events, entries: merged } = makeEnv(entries);
	const r = processDownlinkTx({ ...DL, id: "dl-confirm" }, opts);
	assert.equal(r.state, "consumed");
	assert.equal(r.reason, "landed");
	const confirms = collectConfirmedIds(merged);
	assert.ok(confirms.has("dl-confirm"));
	assert.equal(events.filter((e) => e["type"] === "consume").length, 1);
	assert.equal(events[0]["by"], "origin-poll");
});

test("tx-confirm-deletes ①b already-confirmed：核销标记在、文件残留 → 补偿删除（consumed）", () => {
	const entries: EntryLike[] = [
		{ type: "custom", customType: DL_CONFIRM_ENTRY, data: { downlinkId: "dl-res", at: "t" } },
	];
	let discarded = 0;
	const { opts, events } = makeEnv(entries);
	const r = processDownlinkTx({ ...DL, id: "dl-res" }, { ...opts, discard: () => discarded++ });
	assert.equal(r.state, "consumed");
	assert.equal(r.reason, "already-confirmed");
	assert.equal(discarded, 1);
	assert.equal(events.length, 0, "不重复落 consume 事件（幂等收尾）");
});

test("tx-consume-retained ①注入失败（inject 抛错）→ retry，文件保留（poll 层不 discard）", async () => {
	const dir = tempDir();
	try {
		const dl = writeDownlink(dir, { targetSessionId: "tab-s", sender: FROM, text: "会失败的任务", at: "t" });
		const seen: string[] = [];
		const h = startPolling({
			dir,
			intervalMs: 5,
			getSessionId: () => "tab-s",
			onMail: () => {},
			onDownlink: () => {
				seen.push("attempt");
				throw new Error("inject failed");
			},
			setTimer: (fn, ms) => setInterval(fn, ms),
		});
		await new Promise((r) => setTimeout(r, 30));
		h.stop();
		assert.ok(seen.length >= 1, "至少尝试注入一次");
		assert.equal(listDownlinksFor(dir, "tab-s").length, 1, "确认失败文件必须保留（重注入判据）");
		void dl;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tx-compaction-reinject ②compaction 模拟：pending 存在、entries 无正文、空闲 → 重注入（幂等防双投）", () => {
	const entries: EntryLike[] = [
		{ type: "custom", customType: DL_PENDING_ENTRY, data: { downlinkId: "dl-swallow", at: "t", text: "被吞的任务书" } },
		// compaction 之后的会话：无该正文用户消息，无 confirm。
		{ type: "message", message: { role: "user", content: "别的输入" } },
	];
	const { opts, events, injectCount } = makeEnv(entries);
	let gateOpen = true;
	(opts as Record<string, unknown>)["mayReinject"] = () => gateOpen; // 空闲且队列空：排队的消息已被吞
	const r1 = processDownlinkTx({ ...DL, id: "dl-swallow", text: "被吞的任务书" }, opts);
	assert.equal(r1.state, "retry");
	assert.equal(r1.reason, "injected-await-confirm");
	assert.equal(injectCount(), 1, "重注入一次");
	// 门关上（回合在跑）→ 不向队列重复灌副本
	gateOpen = false;
	const r2 = processDownlinkTx({ ...DL, id: "dl-swallow", text: "被吞的任务书" }, opts);
	assert.equal(r2.state, "retry");
	assert.equal(r2.reason, "awaiting-confirm");
	assert.equal(injectCount(), 1, "门关时不重复注入");
	assert.equal(events.filter((e) => e["subtype"] === "reinjected").length, 1);
});

test("tx-exactly-once-landed ④poll 层「恰好一次落地」回归：确认前不删、确认后删且不再触发", async () => {
	const dir = tempDir();
	try {
		writeDownlink(dir, { targetSessionId: "tab-s", sender: FROM, text: "恰好一次落地的任务", at: "t" });
		const seen: string[] = [];
		let landed = false;
		const h = startPolling({
			dir,
			intervalMs: 5,
			getSessionId: () => "tab-s",
			onMail: () => {},
			onDownlink: () => {
				seen.push("attempt");
				return landed ? "consumed" : "retry";
			},
			setTimer: (fn, ms) => setInterval(fn, ms),
		});
		await new Promise((r) => setTimeout(r, 20));
		assert.ok(seen.length >= 1, "至少尝试一次");
		assert.equal(listDownlinksFor(dir, "tab-s").length, 1, "未确认：文件保留");
		const before = seen.length;
		landed = true; // 模拟消息落地确认
		await new Promise((r) => setTimeout(r, 20));
		h.stop();
		assert.equal(listDownlinksFor(dir, "tab-s").length, 0, "确认后才删（恰好一次落地）");
		assert.equal(seen.length, before + 1, "确认后收口一次，不再触发");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tx-exactly-once-landed ④b 确认后文件消失，不重复注入（exactly once）", async () => {
	const dir = tempDir();
	try {
		const dl = writeDownlink(dir, { targetSessionId: "tab-s", sender: FROM, text: "once", at: "t" });
		const seen: string[] = [];
		const h = startPolling({
			dir,
			intervalMs: 5,
			getSessionId: () => "tab-s",
			onMail: () => {},
			onDownlink: () => {
				seen.push("attempt");
				return "consumed";
			},
			setTimer: (fn, ms) => setInterval(fn, ms),
		});
		await new Promise((r) => setTimeout(r, 30));
		h.stop();
		assert.equal(seen.length, 1, "消费一次");
		assert.equal(listDownlinksFor(dir, "tab-s").length, 0);
		void dl;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tx-events ③consume/retry 事件断言（事务层全路径）", () => {
	// 落地路径 → consume(by origin-poll)
	const landed: EntryLike[] = [{ type: "message", message: { role: "user", content: "hello tx" } }];
	const a = makeEnv(landed);
	processDownlinkTx({ ...DL, id: "dl-e1", text: "hello tx" }, a.opts);
	assert.deepEqual(
		a.events.map((e) => [e["type"], e["by"], e["messageId"]]),
		[["consume", "origin-poll", "dl-e1"]],
	);
	// 注入抛错路径 → downlink/retry（error 携带）
	const b = makeEnv([], new Error("boom"));
	processDownlinkTx({ ...DL, id: "dl-e2" }, b.opts);
	assert.deepEqual(
		b.events.map((e) => [e["type"], e["subtype"], e["error"]]),
		[["downlink", "retry", "boom"]],
	);
	// 注入成功待确认路径 → downlink/retry(note injected-await-confirm)
	const c = makeEnv([]);
	processDownlinkTx({ ...DL, id: "dl-e3" }, c.opts);
	assert.deepEqual(
		c.events.map((e) => [e["type"], e["subtype"], e["note"]]),
		[["downlink", "retry", "injected-await-confirm"]],
	);
});

test("tx-reconcile：agent_start 核销只在正文真落地时发生（吞掉的不核销）", () => {
	const sink = makeTestMarkerSink();
	const entries: EntryLike[] = sink.entries;
	// pending 标记（存证正文），正文尚未落地
	sink.pi.appendEntry(DL_PENDING_ENTRY, { downlinkId: "dl-r1", at: "t", text: "任务书正文X" });
	let n = reconcilePendingMarkers(sink.pi, () => entries);
	assert.equal(n, 0, "正文未落地：不核销");
	// 消息落地
	entries.push({ type: "message", message: { role: "user", content: "[downlink from dispatcher /p] 任务书正文X" } });
	n = reconcilePendingMarkers(sink.pi, () => entries);
	assert.equal(n, 1, "正文落地：补核销");
	assert.equal(collectConfirmedIds(entries).has("dl-r1"), true);
	// 幂等
	assert.equal(reconcilePendingMarkers(sink.pi, () => entries), 0);
});

test("tx-helpers：messageTextInEntries 覆盖 string 与 content 数组两种形态", () => {
	const entries: EntryLike[] = [
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "前缀：目标正文片段" }] } },
	];
	assert.equal(messageTextInEntries(entries, "目标正文片段"), true);
	assert.equal(messageTextInEntries(entries, "不存在的正文"), false);
});

test("tx-no-double-delivery：正文已落地时即使 mayReinject 放行也不重注入（防双投）", () => {
	const entries: EntryLike[] = [
		{ type: "custom", customType: DL_PENDING_ENTRY, data: { downlinkId: "dl-dd", at: "t", text: "已落地任务" } },
		{ type: "message", message: { role: "user", content: "[downlink from dispatcher /p] 已落地任务" } },
	];
	const { opts, injectCount } = makeEnv(entries);
	(opts as Record<string, unknown>)["mayReinject"] = () => true;
	const r = processDownlinkTx({ ...DL, id: "dl-dd", text: "已落地任务" }, opts);
	assert.equal(r.state, "consumed");
	assert.equal(r.reason, "landed");
	assert.equal(injectCount(), 0, "不重复注入");
});

/* ---------- 2026-11-21 双投修复单：claim 与 poll 竞态去重 ---------- */

test("tx-claim-race ①claim 路径去重判定：poll 已注入（pending 在、正文未落地）→ downlinkAlreadyInjected=true，claim 跳过", () => {
	const entries: EntryLike[] = [
		{ type: "custom", customType: DL_PENDING_ENTRY, data: { downlinkId: "dl-race", at: "t", text: "竞态任务书" } },
	];
	// 真机形态：poll 注入成功（retry/injected-await-confirm，文件保留），
	// fresh spawn 的 session_start claim 随后看到同一封 downlink。
	assert.equal(downlinkAlreadyInjected(entries, "dl-race", "竞态任务书"), true, "pending 痕迹在：claim 必须跳过");
});

test("tx-claim-race ②claim 先注入（claim 自身不落 pending，正文落地）→ poll 侧 landed 收口不重注入", () => {
	// claim 路径注入后正文已进入会话（无 pending/confirm 标记——老实例形态）。
	const entries: EntryLike[] = [
		{ type: "message", message: { role: "user", content: "[downlink from dispatcher /p] 竞态任务书" } },
	];
	assert.equal(downlinkAlreadyInjected(entries, "dl-race", "竞态任务书"), true, "正文落地：poll 不重注入");
	const { opts, injectCount, events } = makeEnv(entries);
	const r = processDownlinkTx({ ...DL, id: "dl-race", text: "竞态任务书" }, opts);
	assert.equal(r.state, "consumed");
	assert.equal(r.reason, "landed");
	assert.equal(injectCount(), 0, "poll 侧零注入（防双投）");
	assert.equal(events.filter((e) => e["type"] === "consume").length, 1);
});

test("tx-claim-race ③先后模拟：claim 注入（无标记）→ poll 事务按 landed 收口；claim 晚到按 pending 跳过", () => {
	const sink = makeTestMarkerSink();
	const entries: EntryLike[] = sink.entries;
	const TEXT = "竞态任务书3";
	// poll 先注入：pending 标记 + 正文落地
	processDownlinkTx({ ...DL, id: "dl-race3", text: TEXT }, {
		getEntries: () => entries,
		inject: (envelope) => entries.push({ type: "message", message: { role: "user", content: `[downlink from dispatcher /p] ${envelope.text}` } }),
		appendPending: (id, text) => sink.pi.appendEntry(DL_PENDING_ENTRY, { downlinkId: id, at: new Date().toISOString(), ...(text ? { text } : {}) }),
		appendConfirm: (id) => sink.pi.appendEntry(DL_CONFIRM_ENTRY, { downlinkId: id, at: new Date().toISOString() }),
		discard: () => {},
		pending: () => true,
		emit: () => {},
	});
	// 下一 tick：poll 收口（landed → consumed），不重注入
	const { opts, injectCount } = makeEnv(entries);
	const r = processDownlinkTx({ ...DL, id: "dl-race3", text: TEXT }, opts);
	assert.equal(r.state, "consumed");
	assert.equal(injectCount(), 0);
	// 反向竞态：fresh spawn claim 看到同一封 → downlinkAlreadyInjected 跳过
	assert.equal(downlinkAlreadyInjected(entries, "dl-race3", TEXT), true);
	// 干净会话：claim 正常放行
	assert.equal(downlinkAlreadyInjected([], "dl-race3", TEXT), false);
});

/* ---------- revoke 第四态修复单（2026-12-07）：consume-but-not-landed 病灶反向锁 ---------- */

test("revoke-fourth-state ①consume-but-not-landed：dl-revoke 标记收口 pending，poll 丢弃队列文件零注入", () => {
	// 病灶形态：pending 标记在（已注入），正文未落地（消息挂在 followUp 队列被撤回）。
	const env1 = makeEnv([]);
	processDownlinkTx({ ...DL, id: "dl-4s1", text: "撤回的任务书" }, env1.opts);
	// 此时 entries 里应有 pending 标记（注入痕迹在、正文未落地）
	const entries = env1.entries;
	assert.equal(downlinkAlreadyInjected(entries, "dl-4s1", "撤回的任务书"), true);
	// 派方撤回：tab 侧落 dl-revoke 会话标记（handlers ctl revokePending 同款）
	env1.sink.pi.appendEntry(DL_REVOKE_ENTRY, { downlinkId: "dl-4s1", at: new Date().toISOString() });
	// 注入痕迹判定收口：revoked 在场 → 不再视为待注入
	const st = downlinkInjectionState(entries, "dl-4s1", "撤回的任务书");
	assert.equal(st.revoked, true);
	assert.equal(st.pending, true);
	// 下一 tick：poll 直接丢弃队列文件（consumed/revoked），零注入零重投
	const env2 = makeEnv(entries);
	const r = processDownlinkTx({ ...DL, id: "dl-4s1", text: "撤回的任务书" }, env2.opts);
	assert.equal(r.state, "consumed");
	assert.equal(r.reason, "revoked");
	assert.equal(env2.injectCount(), 0, "已撤销的下行绝不重注入（零感知）");
	assert.ok(env2.events.some((e) => e["type"] === "downlink" && e["subtype"] === "skip" && e["note"] === "revoked-skip"), "skip 事件留痕");
	// fresh spawn claim 同款跳过
	assert.equal(downlinkAlreadyInjected(entries, "dl-4s1", "撤回的任务书"), true);
});

test("revoke-fourth-state ②reconcile 跳过已撤销的 pending（撤回后正文永不落地是预期形态）", () => {
	const sink = makeTestMarkerSink();
	const entries: EntryLike[] = sink.entries;
	sink.pi.appendEntry(DL_PENDING_ENTRY, { downlinkId: "dl-4s2", at: "t", text: "已撤回任务书" });
	sink.pi.appendEntry(DL_REVOKE_ENTRY, { downlinkId: "dl-4s2", at: "t" });
	assert.equal(reconcilePendingMarkers(sink.pi, () => entries), 0, "已撤销：不核销不补写 confirm");
	assert.equal(collectConfirmedIds(entries).has("dl-4s2"), false);
});

test("revoke-fourth-state ③已撤销的下行 claim 路径零感知（痕迹判定含 revoked）", () => {
	const entries: EntryLike[] = [
		{ type: "custom", customType: DL_REVOKE_ENTRY, data: { downlinkId: "dl-4s3", at: "t" } },
	];
	assert.equal(downlinkAlreadyInjected(entries, "dl-4s3", "正文X"), true, "revoke 标记在场：claim 必须跳过");
});
