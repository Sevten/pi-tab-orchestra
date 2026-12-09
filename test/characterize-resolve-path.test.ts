/**
 * Characterization lock (leg 2, commit 1): pin the CURRENT tab_* tool resolve
 * path before the windowId-consumption refactor. These tests describe the
 * behavior that part C must preserve (behavior-zero-change):
 *  - resolveTabAddress matrix: T-number / label / label-prefix / project path
 *    hit; window-id and bare-number forms fail closed with the retired error.
 *  - adapter resolve semantics: a live row resolves to a Handle, a dead
 *    window row (stale / dead) resolves to undefined.
 *  - handle-flow: once resolved, mutations (rename/sendText) carry the
 *    identity end-to-end and are observable on the FakeAdapter call log.
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveTabAddress, type AddressableRow } from "../domain/tab-address.ts";
import { FakeAdapter, withAdapter, type FakeWindow } from "../infra/tmux-adapter.ts";

const ROWS: AddressableRow[] = [
	{ windowId: "@11", tabId: "T11", label: "T11·av-evasion-c2", project: "/opt/workspace/projects/pi-tab-orchestra", sessionId: "sess-a" },
	{ windowId: "@12", tabId: "T12", label: "T12·llm", project: "/opt/workspace/projects/llm" },
	{ windowId: "@13", tabId: "T13", label: "worker-1" },
	{ windowId: "@15", tabId: "T15", label: "worker-2" },
	{ windowId: "@14", tabId: "T14", label: "released-row", releasedAt: "2026-12-01T00:00:00Z" },
];

test("characterize: addressing by T-number", () => {
	const r = resolveTabAddress("T11", ROWS);
	assert.ok(r.ok);
	assert.equal(r.ok && r.row.windowId, "@11");
	assert.equal(r.ok && r.display, "T11");
});

test("characterize: addressing by exact label and unique prefix", () => {
	const exact = resolveTabAddress("worker-1", ROWS);
	assert.ok(exact.ok);
	const prefix = resolveTabAddress("T11·av", ROWS);
	assert.ok(prefix.ok);
	assert.equal(prefix.ok && prefix.row.tabId, "T11");
});

test("characterize: addressing by project path (full and tail)", () => {
	const full = resolveTabAddress("/opt/workspace/projects/llm", ROWS);
	assert.ok(full.ok);
	assert.equal(full.ok && full.row.tabId, "T12");
	const tail = resolveTabAddress("llm", ROWS);
	assert.ok(tail.ok);
	assert.equal(tail.ok && tail.row.tabId, "T12");
});

test("characterize: window-id / pane-id / bare-number forms fail closed (retired)", () => {
	for (const ref of ["@11", "%3", "5"]) {
		const r = resolveTabAddress(ref, ROWS);
		assert.ok(!r.ok, `${ref} must be rejected`);
		assert.match(r.ok === false ? r.error : "", /retired/);
	}
});

test("characterize: ambiguous label lists candidates, zero-hit refuses", () => {
	const amb = resolveTabAddress("worker", ROWS);
	assert.ok(!amb.ok);
	assert.match(amb.ok === false ? amb.error : "", /ambiguous/);
	// T-number-shaped unknown ref = terminated (never falls back to same-number window)
	const tTerm = resolveTabAddress("T1", ROWS);
	assert.ok(!tTerm.ok);
	assert.match(tTerm.ok === false ? tTerm.error : "", /terminated/);
	const none = resolveTabAddress("nope", ROWS);
	assert.ok(!none.ok);
});

test("characterize: released rows are not addressable by label", () => {
	const r = resolveTabAddress("released-row", ROWS);
	assert.ok(!r.ok);
});

test("characterize: adapter resolve — live row gives Handle, mutation carries identity", async () => {
	const fake = new FakeAdapter([
		{ tabId: "T11", name: "T11·av-evasion-c2", alive: true },
		{ tabId: "T12", name: "T12·llm", alive: false },
	] satisfies FakeWindow[]);
	await withAdapter(fake, async () => {
		const h1 = fake.resolve({ tabId: "T11" });
		assert.ok(h1);
		assert.ok(!JSON.stringify(h1).includes("@"), "Handle must never expose a raw window id");
		const hDead = fake.resolve({ tabId: "T12" });
		assert.equal(hDead, undefined, "dead window must not resolve");
		const hMissing = fake.resolve({ label: "no-such-tab" });
		assert.equal(hMissing, undefined);

		await fake.rename(h1!, "new-name");
		assert.deepEqual(fake.log.rename, [{ tabId: "T11", name: "new-name" }]);
		await fake.sendText(h1!, "hello", false);
		assert.deepEqual(fake.log.sendText, [{ tabId: "T11", text: "hello", submit: false }]);
	});
});
