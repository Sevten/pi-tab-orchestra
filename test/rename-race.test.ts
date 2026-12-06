/**
 * Rename race regression lock (design §7, leg 3): adapter.rename() is
 * read-compare-write. Two interleaved renamers: A reads X, B renames to Y,
 * A's write is REFUSED (structured RenameOutcome with rejected=true, current=Y)
 * and a `rename-race` event is emitted (from/expected/targetName). Matching
 * expectation writes normally.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_PPS_TEST = "1";

import { FakeAdapter, withAdapterAsync, type RenameOutcome } from "../infra/tmux-adapter.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-rename-race-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;

after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

/** Read every emitted event line under the state root's events/ trees. */
function eventLines(): string[] {
	const root = join(STATE_ROOT, "events");
	if (!existsSync(root)) return [];
	const out: string[] = [];
	for (const proj of readdirSync(root)) {
		const dir = join(root, proj);
		for (const f of readdirSync(dir)) out.push(readFileSync(join(dir, f), "utf8"));
	}
	return out;
}

describe("rename race (design §7 read-compare-write)", () => {
	it("interleaved: A expects X, B renamed to Y -> A refused, rename-race event emitted", async () => {
		mkdirSync(join(STATE_ROOT, "events", "rename-race-proj"), { recursive: true });
		const fake = new FakeAdapter([{ tabId: "T9", name: "X" }]);
		await withAdapterAsync(fake, async () => {
			// A read X (its expectation), then B renamed to Y before A wrote:
			// simulate the concurrent change by overriding the name view.
			fake.name = () => "Y";
			const h = fake.resolve({ tabId: "T9" });
			assert.ok(h);
			const r: RenameOutcome = await fake.rename(h, "A-name", "X");
			assert.equal(r.ok, false, "A's write is refused on mismatch");
			assert.equal(r.rejected, true, "structured refusal (rejected flag)");
			assert.equal(r.current, "Y", "refusal carries the observed current name");
		});
		// rename-race event in the audit trail (from/expected/targetName present).
		const all = eventLines().join("\n");
		assert.match(all, /rename-race/, "rename-race event emitted");
		assert.match(all, /"expected":"X"/, "event carries expected");
		assert.match(all, /"targetName":"A-name"/, "event carries the refused target name");
		// window NOT renamed by the refused write
		assert.equal(fake.name(fake.resolve({ tabId: "T9" })!), "Y", "concurrent rename to Y stands; refused write did not touch it");
			assert.notEqual(fake.windows.get("T9")?.name, "A-name", "refused write never wrote");
	});

	it("matching expectation writes normally (happy path)", async () => {
		const fake = new FakeAdapter([{ tabId: "T8", name: "old" }]);
		await withAdapterAsync(fake, async () => {
			const r = await fake.rename(fake.resolve({ tabId: "T8" })!, "new", "old");
			assert.deepEqual(r, { ok: true, stderr: "" });
			assert.equal(fake.windows.get("T8")?.name, "new");
			assert.deepEqual(fake.log.rename, [{ tabId: "T8", name: "new" }], "exactly one write, no refusal");
		});
	});

	it("no expectation = pass-through write (documented legacy shape)", async () => {
		const fake = new FakeAdapter([{ tabId: "T7", name: "a" }]);
		await withAdapterAsync(fake, async () => {
			const r = await fake.rename(fake.resolve({ tabId: "T7" })!, "b");
			assert.equal(r.ok, true, "undefined expectation bypasses the compare");
		});
	});
});
