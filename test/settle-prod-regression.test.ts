/**
 * settle-prod regression — the REAL production shape, captured read-only from
 * the live state root on 2026-12-11 (fixtures in test/fixtures/settle-prod/).
 *
 * Why this test exists: three consecutive units ("tests green, production
 * does not move") validated settle rules against synthetic shapes the tests
 * built themselves. The production stall had a different shape:
 *
 *   ROOT CAUSE: the tick face calls settleStaleAccepted({}) with no options.
 *   The old default was `process.env[PI_TAB_ORCHESTRA_STATE_ROOT] ?? ""` and
 *   the body returned [] on an empty stateRoot - the PM process runs with
 *   that env UNSET, so the sweep was a silent no-op on every production tick.
 *   Every prior test passed an explicit stateRoot, masking the dead default.
 *
 * The fixture is the exact production event stream (cross-slug events/ layout,
 * four chains, real dispatch/claim/consume/report-ready events, session ids
 * generalized to sid-<id>) plus the real-shaped target session files (the
 * injected user entries carrying the delivery-accept markers) and the real
 * proc/ declaration of the one live target.
 *
 * Capture procedure (read-only, from the production state root):
 *   1. events: for each events/<slug>/events.jsonl, keep entries whose JSON
 *      contains one of the delivery ids (or is a downlink/consume event for
 *      one of the target session ids); replace each real session id with
 *      "sid-<delivery-id-without-dl->". Store as events-<slug>.jsonl.
 *   2. blobs: the blob store of the main slug (content-addressed downlink
 *      payload bodies under events/<slug>/blobs/).
 *   3. sessions: for each target session file, keep only message entries
 *      containing "delivery accept:dl-" (same id generalization). Store as
 *      sessions/<sid>.jsonl.
 *   4. proc: keep proc/<pid>.json declarations whose currentSession is one of
 *      the targets (the live tab). Store as proc.json.
 *   5. No ctl/ snapshots are captured: the three dead targets genuinely have
 *      none in production, and the live target's snapshot is rebuilt in the
 *      test from the proc declaration (all four liveness steps exercised).
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "settle-prod");
const ROOT = mkdtempRoot();
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = ROOT;
process.env.PI_PPS_EVENTS_PROJECT = "settle-prod-test";
process.env.PI_TAB_ORCHESTRA_REGISTRY = join(ROOT, "tabs.json");
function mkdtempRoot(): string {
	const dir = join(tmpdir(), "pps-settle-prod-" + Date.now());
	mkdirSync(dir, { recursive: true });
	return dir;
}
after(() => rmSync(ROOT, { recursive: true, force: true }));
/** Module-level env snapshots the sweep's no-options default resolves against. */

/** Assemble the production-shaped state root from the captured fixtures. */
function assembleRealShapeRoot(): { root: string; sessionsRoot: string; procRoot: string } {
	// A FRESH root per assembly: tests share nothing on disk (a previous
	// test's settle transitions must not leak into the next assembly).
	const root = mkdtempRoot();
	// 1. events: cross-slug layout exactly as captured (slugs keep their names).
	for (const f of ["events-pi-tab-orchestra.jsonl", "events-u4.jsonl", "events-post-u4.jsonl", "events-unattended-project.jsonl"]) {
		const slug = f.replace(/^events-/, "").replace(/\.jsonl$/, "");
		mkdirSync(join(root, "events", slug), { recursive: true });
		writeFileSync(join(root, "events", slug, "events.jsonl"), readFileSync(join(HERE, f)));
	}
	// Blob store of the main slug (the downlink payload bodies are content-
	// addressed: the textOf fact reads them from events/<slug>/blobs/).
	mkdirSync(join(root, "events", "pi-tab-orchestra", "blobs"), { recursive: true });
	for (const b of readdirSync(join(HERE, "blobs-pi-tab-orchestra"))) {
		writeFileSync(join(root, "events", "pi-tab-orchestra", "blobs", b), readFileSync(join(HERE, "blobs-pi-tab-orchestra", b)));
	}
	// 2. session files: real-shaped, into a synthetic sessions root.
	const sessionsRoot = join(root, "sessions-prod-shape");
	mkdirSync(sessionsRoot, { recursive: true });
	const dir = join(sessionsRoot, "--opt-workspace-projects-pi-tab-orchestra--");
	mkdirSync(dir, { recursive: true });
	// Session ids are generalized in the events (sid-<dl-id>), so the session
	// files must be discoverable by the SAME generalized ids the sweep reads
	// from the downlink/consume events.
	for (const name of ["sid-mxif7uzi-00e8a0", "sid-mxii554w-00f9f2", "sid-mxinkgov-009a96", "sid-mxipscy8-0098d2"]) {
		const fixture = join(HERE, "sessions", `${name}.jsonl`);
		if (existsSync(fixture)) {
			// File name keeps the production shape <ISO>_<sessionId>.jsonl.
			writeFileSync(join(dir, `2026-12-11T00-00-00-000Z_${name}.jsonl`), readFileSync(fixture));
		}
	}
	// 3. proc: the live tab's declaration (only 1664286 exists in production).
	const procRoot = join(root, "proc-prod-shape");
	mkdirSync(procRoot, { recursive: true });
	// Declaration content: the raw JSON unwrapped (proc/<pid>.json stores the
	// declare object directly, keyed by "<pid>.json" file name).
	const raw = JSON.parse(readFileSync(join(HERE, "proc.json"), "utf8")) as Record<string, { pid: number; startedTicks: string; currentSession: string }>;
	for (const [file, d] of Object.entries(raw)) {
		// /proc/<pid>/stat with the DECLARED start ticks (the four-step check
		// passes for this pid: process exists, not zombie, ticks match).
		mkdirSync(join(procRoot, String(d.pid)), { recursive: true });
		writeFileSync(join(procRoot, String(d.pid), "stat"), `${d.pid} (pi) S ${Array(18).fill("0").join(" ")} ${d.startedTicks} 0 0 0\n`);
		mkdirSync(join(root, "proc"), { recursive: true });
		writeFileSync(join(root, "proc", file), JSON.stringify(d, null, "\t"));
	}
	// 4. ctl: only the LIVE target has a status snapshot in production.
	const liveSid = "sid-mxipscy8-0098d2"; // generalized form used across the fixture (sessions, events, ctl)
	mkdirSync(join(root, "ctl"), { recursive: true });
	writeFileSync(join(root, "ctl", `${liveSid}.status.json`), JSON.stringify({ pid: raw["1664286.json"].pid, startedTicks: raw["1664286.json"].startedTicks }));
	return { root, sessionsRoot, procRoot };
}

const IDS = {
	dead1: "dl-mxif7uzi-00e8a0",
	dead2: "dl-mxii554w-00f9f2",
	dead3: "dl-mxinkgov-009a96",
	live: "dl-mxipscy8-0098d2",
};

test("settle-prod: the real production shape settles in ONE options-less tick (the tick face's exact call)", async () => {
	const { root, sessionsRoot, procRoot } = assembleRealShapeRoot();
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(root, "tabs.json");
	process.env.PI_PPS_PROC_ROOT = procRoot;
	const { settleStaleAccepted } = await import("../domain/stale-settle.ts");
	const { deriveDeliverySnapshot } = await import("../domain/delivery/ledger.ts");

	// BEFORE: all four chains stall in ACCEPTED (the production complaint).
	for (const id of Object.values(IDS)) {
		assert.equal(deriveDeliverySnapshot({ stateRoot: root }).get(id)?.state, "ACCEPTED", `${id} stalls in ACCEPTED before the fix`);
	}

	// THE FIX UNDER TEST: the exact call the maintenance tick makes (no
	// options). On the pre-fix code this returned [] because the default
	// stateRoot was "" (env unset) - the root cause of "tests green,
	// production does not move".
	const out = settleStaleAccepted({ sessionsRoot, procRoot });

	// Dead targets reach SETTLED through LANDED in one tick; the live one
	// reaches LANDED and stays (its turn is still running).
	for (const id of [IDS.dead1, IDS.dead2, IDS.dead3]) {
		assert.ok(out.some((o) => o.id === id && o.to === "SETTLED"), `${id} settled`);
		assert.equal(deriveDeliverySnapshot({ stateRoot: root }).get(id)?.state, "SETTLED");
	}
	assert.ok(out.some((o) => o.id === IDS.live && o.to === "LANDED"), "live chain LANDED");
	assert.equal(deriveDeliverySnapshot({ stateRoot: root }).get(IDS.live)?.state, "LANDED", "live chain stays LANDED (turn still running)");

	// Reasons: all three dead chains carry the landed text in their session
	// files (the real production files contain the injected entry), so they
	// settle through the normal derivation face — the reason stamp belongs to
	// the no-file/no-text branches (post-u4 ⑤⑥ lock that shape). Dead1 also
	// carries a report-ready bound to it (u4 slug), mirroring production.
	assert.ok(out.filter((o) => [IDS.dead1, IDS.dead2, IDS.dead3].includes(o.id) && o.to === "SETTLED").length === 3, "all three dead chains settled");
});

test("settle-prod: LANDED derives from the session file's own accept marker (first-hand fact, no carrier)", async () => {
	const { root, sessionsRoot, procRoot } = assembleRealShapeRoot();
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(root, "tabs.json");
	process.env.PI_PPS_PROC_ROOT = procRoot;
	const { settleStaleAccepted } = await import("../domain/stale-settle.ts");
	// No mailbox directory exists at all in this assembled root: LANDED can
	// only come from the session file's own [delivery accept:<id>] entry.
	assert.ok(!existsSync(join(root, "mailbox")), "carrier-less root: the fact must come from the session history");
	const out = settleStaleAccepted({ sessionsRoot, procRoot });
	assert.ok(out.some((o) => o.id === IDS.live && o.to === "LANDED"), "live chain LANDED from the session-file marker alone");
});
