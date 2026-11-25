import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cleanExpired,
	deleteMail,
	formatReportMessage,
	listMailFor,
	startPolling,
	writeMail,
	type Mail,
} from "../delivery/mailbox.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-mailbox-"));
}

const BASE: Omit<Mail, "id"> = {
	originSessionId: "sess-abc",
	from: { label: "api-1234", project: "api" },
	report: "[RETURN REPORT | complete]\nOutcome: done",
	at: "2026-09-18T00:00:00Z",
};

test("write/list/deliver roundtrip: only own mail is visible", () => {
	const dir = tempDir();
	try {
		writeMail(dir, BASE);
		writeMail(dir, { ...BASE, originSessionId: "sess-other" });
		const mine = listMailFor(dir, "sess-abc");
		assert.equal(mine.length, 1);
		assert.equal(mine[0].report, BASE.report);
		// 短总线 id（总线统一单追加面）：`<ms36>-<hex4>`，≤20 字符，无 origin 前缀段
		assert.match(mine[0].id, /^[0-9a-z]+-[0-9a-f]{8}$/);
		assert.ok(mine[0].id.length <= 20, `id length ${mine[0].id.length} <= 20`);
		assert.equal(listMailFor(dir, "sess-other").length, 1);
		assert.equal(listMailFor(dir, "none").length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("deleteMail is idempotent", () => {
	const dir = tempDir();
	try {
		const mail = writeMail(dir, BASE);
		deleteMail(dir, mail.id);
		deleteMail(dir, mail.id); // must not throw
		assert.equal(listMailFor(dir, "sess-abc").length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("unreadable mail is dropped during listing", () => {
	const dir = tempDir();
	try {
		writeMail(dir, BASE);
		writeFileSync(join(dir, "sess-abc-1-deadbeef.json"), "{broken");
		const mine = listMailFor(dir, "sess-abc");
		assert.equal(mine.length, 1); // broken one silently removed
		assert.equal(existsSync(join(dir, "sess-abc-1-deadbeef.json")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cleanExpired drops only old mail", () => {
	const dir = tempDir();
	try {
		const old = writeMail(dir, BASE);
		utimesSync(join(dir, `${old.id}.json`), new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
		const fresh = writeMail(dir, { ...BASE, originSessionId: "x" });
		const removed = cleanExpired(dir, 5000);
		assert.equal(removed, 1);
		assert.equal(listMailFor(dir, "sess-abc").length, 0);
		assert.equal(listMailFor(dir, "x").length, 1);
		deleteMail(dir, fresh.id);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("startPolling: delivers mail once per session id, then stops", async () => {
	const dir = tempDir();
	try {
		writeMail(dir, BASE);
		let sessionId: string | undefined = "sess-abc";
		const delivered: Mail[] = [];
		let intervalRef: ReturnType<typeof setInterval> | undefined;
		const handle = startPolling({
			dir,
			intervalMs: 5,
			getSessionId: () => sessionId,
			onMail: (m) => delivered.push(m),
			setTimer: (fn, ms) => {
				intervalRef = setInterval(fn, ms);
				return intervalRef;
			},
		});
		await new Promise((r) => setTimeout(r, 30));
		handle.stop();
		sessionId = undefined;
		assert.equal(delivered.length, 1); // exactly once: deleted after delivery
		assert.equal(listMailFor(dir, "sess-abc").length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("formatReportMessage prefixes sender identity", () => {
	const text = formatReportMessage({ ...BASE, id: "i" });
	// 老式报告邮件无载荷：无 sid 可带，如实退回旧格式
	assert.match(text, /^\[report from tab api-1234 \(api\)\]/);
	assert.match(text, /RETURN REPORT/);
});

test("formatReportMessage：新格式回执头带 sid（2026-11-17 拍板，解析层精确归属）", () => {
	const text = formatReportMessage({
		...BASE,
		id: "i2",
		from: { label: "api-1234", project: "api", sessionId: "01a1e531-9d2a-77ba" },
	});
	assert.match(text, /^\[report from tab api-1234 \(api\) sid:01a1e531-9d2a-77ba\]/, "新格式示例：[report from tab <label> (<project>) sid:<sessionId>]");
});

/* P1 evidence --------------------------------------------------------- */

test("formatReportMessage: evidence block appended, none noted, legacy untouched", () => {
	const base = {
		id: "i",
		originSessionId: "s",
		from: { label: "l", project: "p" },
		report: "r",
		at: "t",
	};
	// legacy mail (older extension): no evidence key → unchanged text（无载荷 → 旧格式头）
	assert.equal(formatReportMessage({ ...base }), "[report from tab l (p)]\n\nr");
	// non-git project: explicit none note
	assert.match(
		formatReportMessage({ ...base, evidence: null }),
		/\[evidence\] none/i,
	);
	// evidence present: head/dirty line beside the report
	const withEv = formatReportMessage({
		...base,
		evidence: { head: "c3d4e5f6", dirty: ["M x.ts"], at: "T1" },
	});
	assert.match(withEv, /\n\nr\n\n\[evidence\] head now c3d4e5f6, dirty 1 files/); // narrative first
});

test("mail evidence roundtrips through disk", () => {
	const dir = mkdtempSync("/tmp/pps-mbev-");
	try {
		const evidence = { head: "c3d4e5f6", dirty: null, at: "T1" };
		writeMail(dir, {
			originSessionId: "sess-ev",
			from: { label: "l", project: "p" },
			report: "r",
			evidence,
			at: "t",
		});
		const mail = listMailFor(dir, "sess-ev")[0];
		assert.deepEqual(mail.evidence, evidence);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ---------------- kick 邮件短 TTL（§5 backlog：watcher 放弃后残留） ----- */

test("cleanExpired: kick 邮件按更短的 kickTtlMs 老化，报告仍按长 TTL", async () => {
	const fs = await import("node:fs/promises");
	const { writeKickoffMail } = await import("../dispatch/kickoff.ts");
	const dir = await fs.mkdtemp("/tmp/pps-mbt-");
	try {
		// 2h 前的 kick：长 TTL（7d）不动它，短 kickTtl（1h）清它
		writeKickoffMail(dir, { nonce: "k1", label: "a", message: "m", at: "t" });
		await fs.utimes(`${dir}/kick-k1.json`, new Date(Date.now() - 2 * 3600 * 1000), new Date(Date.now() - 2 * 3600 * 1000));
		// 2h 前的报告：不清理
		writeMail(dir, { originSessionId: "o1", from: { label: "t", project: "p" }, report: "r", at: "t" }, Date.now() - 2 * 3600 * 1000);

		assert.equal(cleanExpired(dir, 7 * 24 * 3600 * 1000, Date.now(), 3600 * 1000), 1);
		const names = await fs.readdir(dir);
		assert.ok(!names.some((n) => n.startsWith("kick-")));
				assert.equal(names.length - names.filter((n) => n.startsWith("kick-")).length, 1, "report untouched");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
