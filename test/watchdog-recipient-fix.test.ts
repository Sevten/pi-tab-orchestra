/**
 * watchdog-recipient-fix (2026-12-06) regression locks — same pathology as
 * delivery-routing-fix (9418893), second consumer point (currentPmSessionId).
 *
 * Pathology being locked out: attribution comparison was bare string equality
 * (worker rows project=basename/worktree path vs PM rows project=full hub
 * path -> never equal -> PM never entered liveOrigins -> every alert for
 * code/ workers, tool-loop included, silently dropped at the keptAnomalies
 * filter — debug log only, no mail, no event) since origin-retire 2026-12-02.
 *
 * Locks:
 *  1 (reverse lock of the pathology): code/ worker row (dispatched) + hub PM
 *     row (full path) -> currentPmSessionId returns the PM, and
 *     runWatchdogTick on that worker's tool-loop signal calls
 *     writeWatchdogMail with recipient = the PM session id;
 *  2: foreign project's code/ worker -> does not hit this repo's PM (no mail,
 *     fail-closed kept); no-PM still null;
 *  3 (deliverable 2): dropped-origin trail — a signal whose origin is not in
 *     liveOrigins produces a dropped-origin event in events.json and zero mail.
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPmSessionId, runWatchdogTick, type RegistryTabView } from "../watchdog/watchdog.ts";
import { sameRepo, type SameRepoDeps } from "../domain/repo-identity.ts";
import { listMailFor, type Mail } from "../delivery/mailbox.ts";

const HUB = "/opt/workspace/projects/pi-tab-orchestra";
const FOREIGN = "/opt/workspace/projects/somewhere-else";
const NOW = Date.parse("2026-12-06T06:00:00Z");
const min = (n: number) => new Date(NOW - n * 60000).toISOString();
const tempDir = () => mkdtempSync(join(tmpdir(), "pps-wd-rcpt-fix-"));

/** Injected sameRepo: signature map per directory (git common dir + toplevel). */
function fakeDeps(sigs: Record<string, string[]>): SameRepoDeps {
	return { git: (args, cwd) => (sigs[cwd] ? sigs[cwd].join("\n") + "\n" : null) };
}

/** tool-loop ring: 5 identical bash calls, same non-empty output hash + state sig. */
function loopRing() {
	return Array.from({ length: 5 }, () => ({
		tool: "bash",
		normalized: "npm test",
		outputHash: "abc123def456",
		stateSig: "no-change",
	}));
}

function seedWorkerTick(root: string, workerProject: string, pmSessionId: string | null, opts?: { foreignPm?: string }) {
	const tabSessionId = "worker-t1";
	// Snapshot: tool-loop signal (degradation matrix A6, in E2_KINDS)
	mkdirSync(join(root, "ctl"), { recursive: true });
	writeFileSync(
		join(root, "ctl", `${tabSessionId}.status.json`),
		JSON.stringify({
			sessionId: tabSessionId,
			label: "tab-worker-t1",
			project: workerProject,
			dispatched: true,
			phase: "streaming",
			lastEventAt: min(45),
			failStreak: 0,
			loopRing: loopRing(),
		}),
	);
	// Registry: dispatched worker row (project = code/ path as dispatch writes it)
	// + current PM row (project = full hub path)
	const tabs: RegistryTabView[] = [
		{
			windowId: "@1",
			label: "worker-t1",
			project: workerProject,
			sessionFile: `/s/2026-12-06T00-00-00Z_${tabSessionId}.jsonl`,
			dispatched: true,
			role: "worker",
		},
	];
	if (pmSessionId) {
		tabs.push({
			windowId: "@pm",
			label: "hub-pm",
			project: HUB,
			sessionFile: `/s/2026-12-06T00-00-00Z_${pmSessionId}.jsonl`,
			role: "pm",
		});
	}
	if (opts?.foreignPm) {
		tabs.push({
			windowId: "@fpm",
			label: "foreign-pm",
			project: FOREIGN,
			sessionFile: `/s/2026-12-06T00-00-00Z_${opts.foreignPm}.jsonl`,
			role: "pm",
		});
	}
	writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs }));
	return tabSessionId;
}

function seedMailboxAddress(mailbox: string, sessionId: string): void {
	mkdirSync(mailbox, { recursive: true });
	const slug = sessionId.replace(/[^A-Za-z0-9._-]+/g, "_");
	writeFileSync(join(mailbox, `m000000-${slug}-abcd1234.json`), JSON.stringify({ originSessionId: sessionId }));
}

/** Watchdog mail count only: seeded address files share the mailbox dir and
 *  must not pollute the "zero mail written" assertions. */
const watchdogMailCount = (mailbox: string) =>
	readdirSync(mailbox).filter((f) => {
		if (!f.endsWith(".json")) return false;
		try {
			const m = JSON.parse(readFileSync(join(mailbox, f), "utf8")) as Mail;
			return (m.delivery?.system as { type?: string } | undefined)?.type === "watchdog";
		} catch {
			return false;
		}
	}).length;

const got = (mailbox: string, addr: string, marker: string) =>
	listMailFor(mailbox, addr).filter((m: Mail) => (m.delivery?.text ?? "").includes(marker));

const mailCount = watchdogMailCount;

test("锁 1：code/ 工人 + 枢纽 PM 行 → currentPmSessionId 命中该 PM；tool-loop 告警收件人 = PM", () => {
	const worker = `${HUB}/code`;
	const pm = "pm-live";
	// git signature channel: hub and code/ share the same common dir
	const deps = fakeDeps({
		[HUB]: ["/git/pi-tab-orchestra.git", HUB],
		[`${HUB}/code`]: ["/git/pi-tab-orchestra.git", `${HUB}/code`],
	});
	seedWorkerTick(tempDir(), worker, pm);
	assert.equal(
		currentPmSessionId(
			[
				{ windowId: "@1", label: "worker-t1", project: worker, sessionFile: "/s/2026-12-06T00-00-00Z_worker-t1.jsonl", dispatched: true, role: "worker" },
				{ windowId: "@pm", label: "hub-pm", project: HUB, sessionFile: `/s/2026-12-06T00-00-00Z_${pm}.jsonl`, role: "pm" },
			],
			worker,
			deps,
		),
		pm,
		"worker code/ path hits hub PM via sameRepo",
	);
	// git-unresolvable fallback: nested-prefix channel still hits
	assert.equal(currentPmSessionId([{ windowId: "@pm", label: "pm", project: HUB, sessionFile: `/s/2026-12-06T00-00-00Z_${pm}.jsonl`, role: "pm" }], `${HUB}/code`, fakeDeps({})), pm, "fallback nested prefix hits");
	// real git smoke: sameRepo on this very repo
	assert.ok(sameRepo(HUB, `${HUB}/code`), "real git: hub <-> code/ same repo");
});

test("锁 1（端到端）：runWatchdogTick 对 code/ 工人 tool-loop → writeWatchdogMail 收件人 = PM", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		const pm = "pm-live";
		seedWorkerTick(root, `${HUB}/code`, pm);
		seedMailboxAddress(mailbox, pm);
		runWatchdogTick({ stateRoot: root, mailboxDir: mailbox, sessionsRoot: join(root, "sessions"), now: () => NOW });
		const mail = got(mailbox, pm, "[watchdog·异常]");
		assert.equal(mail.length, 1, "PM received the tool-loop first report");
		assert.match(mail[0].delivery?.text ?? "", /tool-loop/, "signal kind present");
		assert.equal(mailCount(mailbox) - mail.length, 0, "no other mail written");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("锁 2：他项目 code/ 工人 → 不命中本仓 PM（fail-closed）", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		const pm = "pm-live";
		const foreignPm = "foreign-pm";
		seedWorkerTick(root, `${FOREIGN}/code`, pm, { foreignPm });
		seedMailboxAddress(mailbox, pm);
		seedMailboxAddress(mailbox, foreignPm);
		// pure level: foreign code/ worker vs this hub PM -> null (cross-repo: no
		// signature intersection, no nested prefix)
		const deps = fakeDeps({
			[FOREIGN]: ["/git/somewhere-else.git", FOREIGN],
			[`${FOREIGN}/code`]: ["/git/somewhere-else.git", `${FOREIGN}/code`],
			[HUB]: ["/git/pi-tab-orchestra.git", HUB],
		});
		assert.equal(currentPmSessionId([{ windowId: "@pm", label: "pm", project: HUB, sessionFile: `/s/2026-12-06T00-00-00Z_${pm}.jsonl`, role: "pm" }], `${FOREIGN}/code`, deps), null, "foreign code/ worker does not hit this repo's PM");
		// no PM row at all -> null (fail-closed kept)
		assert.equal(currentPmSessionId([{ windowId: "@w", label: "w", project: HUB, sessionFile: "/s/x_w.jsonl", role: "worker" }], HUB, deps), null);
		// end to end: the foreign worker's alert goes to ITS OWN project's PM
		// (FOREIGN PM row, via nested prefix), never to this repo's PM
		runWatchdogTick({ stateRoot: root, mailboxDir: mailbox, sessionsRoot: join(root, "sessions"), now: () => NOW });
		assert.equal(got(mailbox, pm, "[watchdog·异常]").length, 0, "this repo's PM receives nothing");
		assert.equal(got(mailbox, foreignPm, "[watchdog·异常]").length, 1, "foreign PM receives its own worker's alert");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("锁 3（丢弃留痕）：origin 不在 liveOrigins → dropped-origin 事件在场、邮件零写出", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		// Worker snapshot signals whose origin cannot resolve are already filtered at
		// scanAnomalySignals (origin empty -> not scanned). The dropped-with-trace
		// path fires for signals that DO carry an origin not among live dispatched
		// tabs / live PMs — the out-stuck signal, whose origin comes from the
		// downlink envelope sender. Seed a stuck downlink from a dead origin.
		const deadOrigin = "dead-origin-x";
		mkdirSync(mailbox, { recursive: true });
		writeFileSync(
			join(mailbox, "dl-stuck1.json"),
			JSON.stringify({ kind: "downlink", id: "dl-stuck1", targetSessionId: "worker-t1", at: min(60), sender: { sessionId: deadOrigin, label: "dead" } }),
		);
		runWatchdogTick({ stateRoot: root, mailboxDir: mailbox, sessionsRoot: join(root, "sessions"), now: () => NOW });
		// Zero mail written (double-blind killed: not just silent loss)
		assert.equal(mailCount(mailbox), 0, "zero mail written for dropped lines");
		// dropped-origin event present in watchdog events.json
		assert.ok(existsSync(join(root, "watchdog", "events.json")), "events file exists");
		const events = JSON.parse(readFileSync(join(root, "watchdog", "events.json"), "utf8")) as { kind?: string; originSessionId?: string; detail?: string }[];
		const dropped = events.filter((e) => e.kind === "dropped-origin");
		assert.ok(dropped.length >= 1, "dropped-origin event recorded");
		assert.ok(dropped.some((e) => e.originSessionId === deadOrigin), "event carries the original origin");
		assert.match(dropped[0].detail ?? "", /not among live dispatched tabs/, "detail explains the drop");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("既有口径不回归：released PM 行不命中；无归属 project → null", () => {
	const deps = fakeDeps({});
	const released: RegistryTabView = { windowId: "@old", label: "old", project: HUB, sessionFile: "/s/x_old.jsonl", role: "pm", releasedAt: "t" };
	const live: RegistryTabView = { windowId: "@new", label: "new", project: HUB, sessionFile: "/s/x_new.jsonl", role: "pm" };
	assert.equal(currentPmSessionId([released, live], `${HUB}/code`, deps), "x_new", "released row skipped, current PM hit");
	assert.equal(currentPmSessionId([live], undefined, deps), null, "no attribution -> null");
	assert.equal(currentPmSessionId([], `${HUB}/code`, deps), null, "no PM -> null");
});

// keep utimesSync referenced (seed helper parity with sibling suites; unused here)
void utimesSync;
