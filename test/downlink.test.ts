/**
 * Downlink queue（COMM-ARCH-V2 §2.1/§8-5/§8-4，2026-11-09 职责收窄单）。
 *
 * 覆盖：任务书/追加任务两种注入形态、按接收方会话寻址与恰好一次消费、
 * startPolling 的 onDownlink 排空、死信挂账、残留老化，以及 §8-5 多 origin
 * 队列隔离（按会话实例）与 §8-4 旧邮件（tombstone/watchdog）保持原路径。
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, statSync as statSyncDirect } from "node:fs";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
	buildDownlinkEnv,
	cleanStaleDownlinks,
	DEFAULT_DOWNLINK_TTL_MS,
	discardDownlink,
	downlinkPending,
	formatDownlinkMessage,
	listDownlinksFor,
	parseDownlinkEnv,
	resolveDownlinkTtlMs,
	takeDownlink,
	writeDownlink,
} from "../delivery/downlink.ts";
import { startPolling, writeMail, type Mail } from "../delivery/mailbox.ts";
import { mkdtempSync as mkStateTmp, rmSync as rmState } from "node:fs";
import { tmpdir as stateTmpdir } from "node:os";
import { after as afterAll } from "node:test";

// 单 1 必修 2：事件写路径必须有显式状态根（测试绝不写生产根）。这里的用例
// 只测 downlink 队列本身，状态根给一个临时目录让 downlink 事件有处可落。
const TEST_STATE_ROOT = mkStateTmp(join(stateTmpdir(), "pps-downlink-state-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = TEST_STATE_ROOT;
process.env.PI_PPS_EVENTS_PROJECT = process.env.PI_PPS_EVENTS_PROJECT ?? "test-junk";
afterAll(() => rmState(TEST_STATE_ROOT, { recursive: true, force: true }));

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-downlink-"));
}

const FROM = { label: "steward", project: "/opt/workspace/projects/steward" };

test("downlink env: build/parse roundtrip, malformed rejected", () => {
	const env = buildDownlinkEnv("/m").env;
	assert.deepEqual(env, { mailbox: "/m" });
	assert.deepEqual(parseDownlinkEnv(JSON.stringify(env)), env);
	assert.equal(parseDownlinkEnv(undefined), null);
	assert.equal(parseDownlinkEnv("not json"), null);
	assert.equal(parseDownlinkEnv(JSON.stringify({ nonce: "x" })), null);
});

test("downlink: write → list → take once → gone; pending/discard idempotent", () => {
	const dir = tempDir();
	try {
		const dl = writeDownlink(dir, {
			targetSessionId: "tab-1",
			sender: FROM,
			text: "do the thing",
			task: true,
			at: "t",
		});
		assert.equal(downlinkPending(dir, dl.id), true);
		const found = listDownlinksFor(dir, "tab-1");
		assert.equal(found.length, 1);
		assert.equal(found[0].text, "do the thing");
		assert.equal(listDownlinksFor(dir, "tab-2").length, 0, "addressed by receiver id");
		assert.equal(takeDownlink(dir, dl.id)?.id, dl.id);
		assert.equal(takeDownlink(dir, dl.id), null, "exactly once");
		assert.equal(downlinkPending(dir, dl.id), false);

		const dl2 = writeDownlink(dir, { targetSessionId: "tab-1", sender: FROM, text: "x", at: "t" });
		discardDownlink(dir, dl2.id);
		discardDownlink(dir, dl2.id); // idempotent
		assert.equal(downlinkPending(dir, dl2.id), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("format: task book verbatim, appended task carries [downlink from dispatcher]", () => {
	assert.equal(
		formatDownlinkMessage({ id: "i", kind: "downlink", targetSessionId: "t", sender: FROM, text: "book", task: true, at: "t" }),
		"book",
	);
	assert.equal(
		formatDownlinkMessage({ id: "i", kind: "downlink", targetSessionId: "t", sender: FROM, text: "more work", at: "t" }),
		"[downlink from dispatcher /opt/workspace/projects/steward] more work",
	);
});

test("§8-5 队列隔离：多 origin/多 tab 各自独立，互不消费", async () => {
	const dir = tempDir();
	try {
		writeDownlink(dir, { targetSessionId: "a", sender: FROM, text: "for a", at: "t" });
		writeDownlink(dir, { targetSessionId: "b", sender: FROM, text: "for b", at: "t" });
		writeMail(dir, { originSessionId: "a", from: FROM, report: "origin a report", at: "t" });
		writeMail(dir, { originSessionId: "b", from: FROM, report: "origin b report", at: "t" });

		const seen: Record<string, string[]> = { a: [], b: [] };
		const pollers = ["a", "b"].map((id) =>
			startPolling({
				dir,
				intervalMs: 5,
				getSessionId: () => id,
				onMail: (m) => seen[id].push(`mail:${m.report}`),
				// 注入事务化后回调须返回 consumed 才删文件：测试替身立即确认。
				onDownlink: (d) => {
					seen[id].push(`dl:${d.text}`);
					return "consumed";
				},
				setTimer: (fn, ms) => setInterval(fn, ms),
			}),
		);
		await new Promise((r) => setTimeout(r, 40));
		for (const p of pollers) p.stop();
		assert.deepEqual(seen.a.sort(), ["dl:for a", "mail:origin a report"]);
		assert.deepEqual(seen.b.sort(), ["dl:for b", "mail:origin b report"]);
		assert.equal(listDownlinksFor(dir, "a").length, 0);
		assert.equal(listDownlinksFor(dir, "b").length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("§8-4 旧邮件保持原路径：tombstone/watchdog 仍由 onMail 消费，不迁入下行", async () => {
	const dir = tempDir();
	try {
		const tombstone: Omit<Mail, "id"> = {
			originSessionId: "s1",
			kind: "tombstone",
			from: FROM,
			tombstone: { sessionId: "t1", exitedAt: "now", idleMinutes: 30 },
			at: "t",
		};
		const watchdog: Omit<Mail, "id"> = {
			originSessionId: "s1",
			kind: "watchdog",
			from: FROM,
			report: "[watchdog] alert",
			at: "t",
		};
		writeMail(dir, tombstone);
		writeMail(dir, watchdog);
		const got: string[] = [];
		const h = startPolling({
			dir,
			intervalMs: 5,
			getSessionId: () => "s1",
			onMail: (m) => got.push(String(m.kind)),
			onDownlink: () => {
				got.push("downlink");
				return "consumed";
			},
			setTimer: (fn, ms) => setInterval(fn, ms),
		});
		await new Promise((r) => setTimeout(r, 30));
		h.stop();
		assert.deepEqual(got.sort(), ["tombstone", "watchdog"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("死信扫退役：未取件的 downlink 不再转挂账出队（收尾归 cleanStaleDownlinks 下行 TTL）", async () => {
	const dir = tempDir();
	try {
		const dl = writeDownlink(dir, { targetSessionId: "dead-tab", sender: FROM, text: "stale task", at: "t" });
		const old = new Date(Date.now() - 25 * 3600 * 1000);
		utimesSync(join(dir, `dl-${dl.id}.json`), old, old);
		assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith("dl-")), [`dl-${dl.id}.json`], "不扫不出队");
		assert.ok(!readdirSync(dir).includes("dead-letters.jsonl"), "不再写挂账清单");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("残留老化：cleanStaleDownlinks 只清过期下行，不碰报告/新下行", () => {
	const dir = tempDir();
	try {
		const old = writeDownlink(dir, { targetSessionId: "a", sender: FROM, text: "old", at: "t" });
		const oldPath = join(dir, `dl-${old.id}.json`);
		const past = new Date(Date.now() - 25 * 3600 * 1000);
		utimesSync(oldPath, past, past);
		writeDownlink(dir, { targetSessionId: "a", sender: FROM, text: "new", at: "t" });
		writeMail(dir, { originSessionId: "a", from: FROM, report: "r", at: "t" });
		assert.equal(cleanStaleDownlinks(dir, resolveDownlinkTtlMs()), 1);
		const names = readdirSync(dir).filter((n) => n.startsWith("dl-"));
		assert.equal(names.length, 1);
				assert.equal(readdirSync(dir).some((n) => !n.startsWith("dl-") && n.endsWith(".json")), true, "report untouched");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveDownlinkTtlMs: env 覆盖，非法回退默认", () => {
	assert.equal(resolveDownlinkTtlMs({ PI_PPS_DOWNLINK_TTL_MS: "60000" }), 60000);
	assert.equal(resolveDownlinkTtlMs({}), DEFAULT_DOWNLINK_TTL_MS);
	assert.equal(resolveDownlinkTtlMs({ PI_PPS_DOWNLINK_TTL_MS: "bogus" }), DEFAULT_DOWNLINK_TTL_MS);
});

// 2026-11-20 夜真机实证修正单（缺陷② tab_message 落盘假成功）：writeDownlink
// 的 fs 异常必须如实透出为抛错（写失败≠投递成功），不得静默返回假成功。
// 的 fs 异常必须如实透出为抛错（写失败≠投递成功），不得静默返回假成功。
test("writeDownlink: mailbox path blocked by regular file → throws with path (NOT silent success)", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-dl-bad-"));
	try {
		// 邮箱路径本身是一个普通文件：mkdirSync 必失败（EEXIST/ENOTDIR）。
		const blocker = join(dir, "blocker");
		writeFileSync(blocker, "not a dir");
		assert.throws(
			() => writeDownlink(blocker, { targetSessionId: "t", sender: FROM, text: "x", at: "t" }),
			/NOT delivered/,
			"写失败必须抛错并标记 NOT delivered",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("writeDownlink: success path leaves a real non-empty file on disk (post-write verify)", () => {
	const dir = tempDir();
	try {
		const dl = writeDownlink(dir, { targetSessionId: "verify", sender: FROM, text: "hi", at: "t" });
		
		const st = statSyncDirect(join(dir, `dl-${dl.id}.json`));
		assert.ok(st.size > 0, "信封文件必须真实落盘且非空");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
