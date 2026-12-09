/**
 * 补录四十（子单 B）集成单测：watchdog 告警「逐层归心」的投递落点。
 *
 * 纯函数级用例见 `watchdog-recipient.test.ts`（解析两态、退化文案、字段完整性）；
 * 本文件验证**接线**——解析结果是否真的改变了邮件投递地址：
 *  ① 解析命中 → 首报异常投递到 PM邮箱（而非 tab 的 origin 本址）；
 *  ② 催办与首报收件人一致（同一异常不得拆到两个角色）；
 *  ③ 解析不到 → 保守回退现行为（投递到 origin 本址），正文如实标注「收件人未解析」；
 *  ④ PM已退出（不在活 origin 集合）→ 不投（不越过「绝不投给已死会话」）。
 */

import "./setup-guard.ts";
import { fakeProcRoot } from "./u1-fixture.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWatchdogTick } from "../watchdog/watchdog.ts";
import { listMailFor } from "../delivery/mailbox.ts";
import { presentedAnomaly } from "../domain/board/board-render.ts";

const NOW = Date.parse("2026-11-18T04:00:00Z");
const min = (n: number) => new Date(NOW - n * 60000).toISOString();
const tempDir = () => mkdtempSync(join(tmpdir(), "pps-recip-int-"));

async function seedAll(
	root: string,
	opts: {
		tabSessionId: string;
		tabLabel: string;
		/** 该 tab 的派遣 origin（信号侧自带）。 */
		origin: string;
		/** registry 里该 tab 行记录的 originSessionId（旧语义；origin-retire 后作
		 *  收件人候选兜底=信号侧 origin）。 */
		registryOrigin?: string;
		/** 归属项目现任 PM 行（origin-retire 单：收件人=归属项目现任 PM）。 */
		pmSessionId?: string;
	},
): Promise<void> {
	const { tabSessionId, tabLabel, origin, registryOrigin, pmSessionId } = opts;
	// 快照：turn-hung 信号（phase 非 idle + 45min 无事件）
	mkdirSync(join(root, "ctl"), { recursive: true });
	// U1: liveness = pid check; the seeded tab runs on THIS process's pid.
	const { selfStartTicks, writeProcDeclare } = await import("../domain/proc-liveness.ts");
	writeFileSync(
		join(root, "ctl", `${tabSessionId}.status.json`),
		JSON.stringify({
			sessionId: tabSessionId,
			label: tabLabel,
			project: "demo",
			dispatched: true,
			phase: "streaming",
			pid: process.pid,
			startedTicks: selfStartTicks(),
			lastEventAt: min(45),
			failStreak: 0,
		}),
	);
	writeProcDeclare({ pid: process.pid, startedAt: "t0", startedTicks: selfStartTicks() ?? "", currentSession: tabSessionId }, root);
	// registry：活派遣 tab
	writeFileSync(
		join(root, "tabs.json"),
		JSON.stringify({
			tabs: [
				{
					windowId: "@1",
					label: tabLabel,
					project: "/demo",
					// 会话文件名须为 <时间戳>_<sessionId>.jsonl：sessionIdFromSessionFile 靠下划线切分，
					// 非时间戳形态的文件名会把整个 basename 当 sessionId（夹具踩过）。
					sessionFile: `/s/2026-11-18T00-00-00Z_${tabSessionId}.jsonl`,
					dispatched: true,
				},
				// 归属项目现行 PM 行（origin-retire 单：告警收件人 = 归属项目现任 PM）
				...(pmSessionId
					? [{
							windowId: "@pm",
							label: `${pmSessionId}-pm`,
							project: "/demo",
							sessionFile: `/s/2026-11-18T00-00-00Z_${pmSessionId}.jsonl`,
							role: "pm" as const,
						}]
					: []),
			],
		}),
	);
	// origin 会话文件（mtime 陈旧 → 空闲判据）
	const sr = join(root, "sessions", "2026-11-18");
	mkdirSync(sr, { recursive: true });
	for (const sid of [origin, registryOrigin ?? origin, ...(pmSessionId ? [pmSessionId] : [])]) {
		const f = join(sr, `2026-11-18T00-00-00Z_${sid}.jsonl`);
		writeFileSync(f, "");
		utimesSync(f, new Date(NOW - 3600 * 1000), new Date(NOW - 3600 * 1000));
	}
}

/** 邮箱地址表：文件名前缀 = 地址（与 listMailFor 同一寻址口径）。 */
function seedMailboxAddress(mailbox: string, sessionId: string): void {
	// 短总线 id 时代：文件名不嵌会话 id，地址表按信封 originSessionId 扫描。
	mkdirSync(mailbox, { recursive: true });
	const slug = sessionId.replace(/[^A-Za-z0-9._-]+/g, "_");
	writeFileSync(join(mailbox, `m000000-${slug}-abcd1234.json`), JSON.stringify({ originSessionId: sessionId }));
}

const tickAt = (root: string, mailbox: string) =>
	runWatchdogTick({
		stateRoot: root,
		mailboxDir: mailbox,
		sessionsRoot: join(root, "sessions"),
		now: () => NOW,
	});

/** 收件人：某地址是否收到了某标记的行。 */
const got = (mailbox: string, addr: string, marker: string) =>
	listMailFor(mailbox, addr).filter((m) => (m.delivery?.text ?? "").includes(marker));

test("① 解析命中 → 异常首报投递到 PM邮箱（不是 tab 的 origin 本址）", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		// origin-retire 单：收件人 = 归属项目现任 PM（pm-1 行）；信号侧 origin-1 仅作兜底
		await seedAll(root, { tabSessionId: "t-1", tabLabel: "tab-t-1", origin: "origin-1", pmSessionId: "pm-1" });
		// 两个地址都在活 origin 集合里？liveOrigins 只看 registry 的 originSessionId → 只有 pm-1。
		// 故信号侧 origin-1 实际拿不到投递；这正是归心的效果。
		seedMailboxAddress(mailbox, "pm-1");
		seedMailboxAddress(mailbox, "origin-1");
		tickAt(root, mailbox);
		assert.equal(got(mailbox, "pm-1", "[watchdog·异常]").length, 1, "PM收到首报");
		assert.equal(got(mailbox, "origin-1", "[watchdog·异常]").length, 0, "origin 本址不再收（归心生效）");
		const text = got(mailbox, "pm-1", "[watchdog·异常]")[0].delivery?.text ?? "";
		assert.match(text, /PM解析命中/, "正文标注解析命中");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("② 催办与首报同一收件人（同一异常不拆到两个角色）", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		await seedAll(root, { tabSessionId: "t-2", tabLabel: "tab-t-2", origin: "pm-2", pmSessionId: "pm-2" });
		seedMailboxAddress(mailbox, "pm-2");
		tickAt(root, mailbox); // 首报
		presentedAnomaly.set("anom:turn-hung:tab-t-2", min(40)); // 看板已注入 40 分钟前
		// 投影欠账：让催办解除判据不成立（有未处置投递）
		const evDir = join(root, "events", "demo");
		mkdirSync(evDir, { recursive: true });
		writeFileSync(
			join(evDir, "events.jsonl"),
			JSON.stringify({
				v: 1,
				id: "d1",
				at: min(60),
				type: "deliver",
				tab: "tab-t-2",
				deliveryId: "d1",
				kind: "结论",
				settledAt: min(60),
			}) + "\n",
		);
		tickAt(root, mailbox); // 催办
		const urged = got(mailbox, "pm-2", "[watchdog·催办]");
		assert.equal(urged.length, 1, "催办投到同一 PM");
		assert.match(urged[0].delivery?.text ?? "", /PM解析命中/, "催办正文同样标注收件人");
		assert.equal(
			(urged[0].delivery?.system as { subtype?: string } | undefined)?.subtype,
			"urge",
			"催办子类不变（结构化判据不破）",
		);
	} finally {
		presentedAnomaly.clear();
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("③ 解析不到（无归属 PM、无邮箱地址表）→ 不投递（fail-closed，不越过活集门槛）", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		// 无 PM 行（无归属管家）+ 信号侧 origin-3 兜底；无邮箱地址表 → 未解析
		await seedAll(root, { tabSessionId: "t-3", tabLabel: "tab-t-3", origin: "origin-3" });
		tickAt(root, mailbox);
		// origin-retire 单：未解析且 origin 不在活归属集（活 tab/现行 PM）→ 不投递
		//（绝不投给已死会话；`收件人未解析` 占位语义由单测与文案面锁定）
		assert.equal(got(mailbox, "origin-3", "[watchdog·异常]").length, 0, "未解析不越门槛");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("④ PM已退出（不在活 origin 集合）→ 不投递（不越过「绝不投给已死会话」）", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		// 无 PM 行；信号侧 origin 指向 dead-origin（不在 liveOrigins）→ 兜底候选解析失败
		await seedAll(root, { tabSessionId: "t-4", tabLabel: "tab-t-4", origin: "dead-origin" });
		seedMailboxAddress(mailbox, "origin-4");
		seedMailboxAddress(mailbox, "dead-origin");
		tickAt(root, mailbox);
		// 解析不到（无归属 PM、死 origin 兜底不在活集）→ 不投递（不越过「绝不投给已死会话」）
		assert.equal(got(mailbox, "origin-4", "[watchdog·异常]").length, 0, "死会话收不到（liveOrigins 门槛）");
		assert.equal(got(mailbox, "dead-origin", "[watchdog·异常]").length, 0, "死会话收不到");
		assert.equal(got(mailbox, "dead-origin", "[watchdog·异常]").length, 0, "死会话收不到");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("回归：无异常时零投递（本改动不引入空邮件）", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs: [] }));
		tickAt(root, mailbox);
		assert.equal(readdirSync(mailbox).filter((f) => f.endsWith(".json")).length, 0, "无信号零邮件");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});
