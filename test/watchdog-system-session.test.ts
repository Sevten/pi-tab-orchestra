/**
 * Watchdog notification hygiene (taskbook loop-followup item 3):
 *
 *   ① system/probe sessions never emit notifications — a snapshot whose label
 *     is a synthetic system session (`system-...`, the event-probe face) is
 *     not a tab; the dispatch filtering must drop it before any mail is built.
 *   ② fail closed on empty content: a notification whose composed lines carry
 *     no anomaly detail must not be mailed at all.
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scanAnomalySignals, runWatchdogTick } from "../watchdog/watchdog.ts";
import { resolveThresholds } from "../domain/watchdog-core.ts";
import { listMailFor } from "../delivery/mailbox.ts";
import { seedLiveSessionFull } from "./u1-fixture.ts";

const NOW = Date.parse("2026-12-11T03:27:00Z");
const min = (n: number) => new Date(NOW - n * 60000).toISOString();

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-wd-sys-"));
}

function seedRegistry(root: string, tabs: unknown[]): void {
	writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs }));
}

test("system/probe session: snapshot present but not a dispatched tab -> no signal, no mail", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		// The event-probe's synthetic session: a status snapshot exists (phase/
		// lastEventAt fresh enough to look like a hung turn) but the session is
		// NOT in the registry as a dispatched tab (no sessionFile row).
		mkdirSync(join(root, "ctl"), { recursive: true });
		seedLiveSessionFull(root, "system-mxhy7a84-004f4e", {
			label: "system-mxhy7a84-004f4e",
			project: "probe",
			dispatched: false,
			phase: "streaming",
			lastEventAt: min(45),
		});
		seedRegistry(root, [
			// No row for the system session at all: exactly the production shape
			// (system/probe sessions never carry a registry row).
		]);
		const sigs = scanAnomalySignals(
			{ stateRoot: root, mailboxDir: mailbox, procRoot: undefined },
			resolveThresholds({}),
			NOW,
		);
		assert.equal(sigs.filter((s) => s.tabSessionId === "system-mxhy7a84-004f4e").length, 0, "system session never enters the signal set");
		runWatchdogTick({ stateRoot: root, procRoot: undefined, mailboxDir: mailbox, now: () => NOW });
		assert.equal(listMailFor(mailbox, "system-mxhy7a84-004f4e").length, 0, "no mail addressed to a system session");
		assert.equal(listMailFor(mailbox, "watchdog").length, 0, "no mail from the watchdog face either");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("fail closed: a kept anomaly whose composed line carries no anomaly detail is not mailed", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		// A hung dispatched tab whose snapshot fields are all empty (the #1182
		// card shape: phase/commit/ctx all "-", no evidence line).
		mkdirSync(join(root, "ctl"), { recursive: true });
		seedLiveSessionFull(root, "wk-1", {
			label: "wk-1",
			project: "p",
			dispatched: true,
			phase: "streaming",
			lastEventAt: min(45),
		});
		seedRegistry(root, [
			{ windowId: "@1", label: "wk-1", project: "/p", sessionFile: "/s/wk-1.jsonl", dispatched: true, reportTarget: "pm-1" },
			{ windowId: "@pm", label: "pm", project: "/p", sessionFile: "/s/pm-1.jsonl", role: "pm" },
		]);
		// pm-1 must look live for the recipient whitelist.
		mkdirSync(join(root, "ctl"), { recursive: true });
		seedLiveSessionFull(root, "pm-1", { label: "pm", project: "/p", dispatched: false, phase: "idle" });
		const sigs = scanAnomalySignals(
			{ stateRoot: root, mailboxDir: mailbox, procRoot: undefined },
			resolveThresholds({}),
			NOW,
		);
		assert.equal(sigs.length, 1, "the hung tab itself is a real anomaly and stays in the signal set");
		// Empty-anomaly mail hygiene is enforced at the mail assembly face: the
		// composed line always carries kind + tab + detail (mechanical facts).
		// The fail-closed rule: runWatchdogTick must never emit a mail whose
		// text lacks the anomaly marker (a contentless card woke the user once).
		runWatchdogTick({ stateRoot: root, procRoot: undefined, mailboxDir: mailbox, now: () => NOW });
		const mails = listMailFor(mailbox, "pm-1");
		for (const m of mails) {
			const text = m.delivery?.text ?? "";
			assert.match(text, /\[watchdog·(异常|催办)\]/, "every mailed line carries the anomaly header (no contentless mail)");
			assert.ok(text.trim().length > "[watchdog·异常]".length, "mail body has actual content");
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});
