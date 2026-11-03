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
} from "../mailbox.ts";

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
		assert.match(mine[0].id, /^sess-abc-\d+-[0-9a-f]+$/);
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
	assert.match(text, /^\[report from tab api-1234 \(api\)\]/);
	assert.match(text, /RETURN REPORT/);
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
	// legacy mail (older extension): no evidence key → unchanged text
	assert.equal(formatReportMessage({ ...base }), "[report from tab l (p)]\n\nr");
	// non-git project: explicit none note
	assert.match(
		formatReportMessage({ ...base, evidence: null }),
		/\[evidence\] none/i,
	);
	// evidence present: baseline/head/diff lines beside the report
	const withEv = formatReportMessage({
		...base,
		evidence: {
			baseline: { head: "a1b2c3d4", dirty: [], at: "T0" },
			head: "c3d4e5f6",
			dirty: ["M x.ts"],
			diffStat: " x.ts | 1 +",
			at: "T1",
		},
	});
	assert.match(withEv, /\n\nr\n\n\[evidence\] baseline a1b2c3d4/); // narrative first, evidence after
	assert.match(withEv, /\[evidence\] baseline a1b2c3d4/);
	assert.match(withEv, /diff vs baseline:/);
});

test("mail evidence roundtrips through disk", () => {
	const dir = mkdtempSync("/tmp/pps-mbev-");
	try {
		const evidence = {
			baseline: { head: "a1b2c3d4", dirty: ["M z"], at: "T0" },
			head: "c3d4e5f6",
			dirty: null,
			diffStat: null,
			at: "T1",
		};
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
