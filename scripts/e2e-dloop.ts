/**
 * Real-chain delivery smoke (U2 follow-up deliverable 6, taskbook
 * u2-first-night - hard acceptance): the full loop that was green in unit
 * tests and dead in production for the whole first night.
 *
 *   spawn -> spawned tab declared + alive -> kickoff consumed
 *   -> tab goes idle -> a second message (tab_message path) is claimed AND
 *   injected while idle -> ACCEPTED then LANDED written -> ack/confirm face.
 *
 * Everything runs under an isolated state root (TMP); teardown asserts the
 * production registry row count AND the production delivery ledger id set
 * are unchanged (caller-side isolation, deliverable D).
 *
 * Run: node --experimental-strip-types scripts/e2e-tabs.ts (or npx tsx).
 * Needs tmux + a pi install; drives real pi processes but sends no model
 * request (the seeded turn ends immediately without LLM output: the tab's
 * stub turn is the injected message itself reaching the session file).
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, readdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTmux } from "../infra/tmux-adapter.ts";
import { assertProductionRegistryUnchanged, productionRegistryRowCount, assertProductionLedgerUnchanged, productionDeliveryIds, removeBareRowsForWindows } from "./e2e-isolation.ts";
import { writeDownlink, listDownlinksFor } from "../delivery/downlink.ts";
import { recordBirth } from "../domain/delivery/ledger.ts";
import { filePath as downlinkPath } from "../core/tab-env.ts";

// Event + state isolation: e2e fabrications must never reach the production
// state root. The spawned tab inherits this env (see envJson below).
const TMP = mkdtempSync(join(tmpdir(), "pps-e2e-"));
process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = TMP;
process.env["PI_TAB_ORCHESTRA_REGISTRY"] = join(TMP, "tabs.json");
process.env["PI_PPS_EVENTS_PROJECT"] = "e2e-dloop-junk";
// The spawned windows are visible to the PM process's auto-adopt ticker, which
// runs against the PRODUCTION registry: the ticker adopted each spawned window
// as a bare `loopfix-adhoc` row mid-run and the post-run leak guard failed
// three times in a row (2026-12-11). The smoke manages its own windows; adopt
// of them is noise by construction.
process.env["PI_PPS_AUTO_ADOPT"] = "0";

const REPO = process.cwd();
// One mailbox for the whole loop: the dispatcher (this process) writes into
// it and the spawned tab carries the same dir in its env (context.ts reads
// PI_TAB_ORCHESTRA_MAILBOX at createState).
const MAILBOX = join(TMP, "mailbox");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error(`waitUntil timeout (${what}) after ${timeoutMs}ms`);
		await sleep(150);
	}
}

function deliveryEvents(id: string): Array<Record<string, unknown>> {
	const out: Array<Record<string, unknown>> = [];
	const eventsDir = join(TMP, "events");
	if (!existsSync(eventsDir)) return out;
	for (const slug of readdirSync(eventsDir)) {
		const p = join(eventsDir, slug, "events.jsonl");
		if (!existsSync(p)) continue;
		for (const line of readFileSync(p, "utf8").split("\n")) {
			if (!line.includes(id)) continue;
			try {
				const e = JSON.parse(line) as Record<string, unknown>;
				if (e.type === "delivery") out.push(e);
			} catch { /* half line */ }
		}
	}
	return out;
}

const hasTransition = (id: string, from: string, to: string) =>
	deliveryEvents(id).some((e) => e.from === from && e.to === to);

const prodRowsBefore = productionRegistryRowCount();
const prodDeliveryIdsBefore = productionDeliveryIds();

async function main() {

	// 1. Fresh session file for the spawned tab (clean mode, same as dispatch.ts).
	const sm = SessionManager.create(REPO);
	sm.appendSessionInfo("e2e delivery loop smoke");
	const header = sm.getHeader();
	const lines = [JSON.stringify(header), ...sm.getEntries().map((e) => JSON.stringify(e))];
	const file = sm.getSessionFile() as string;
	writeFileSync(file, lines.join("\n") + "\n", { flag: "wx" });
	const tabSessionId = file.match(/([0-9a-f-]{36})\.jsonl$/)?.[1] ?? "";
	if (!tabSessionId) throw new Error("cannot derive the tab session id from the file name");
	console.log("tab session:", tabSessionId);

	// 2. Spawn the tab (isolated state root travels with it).
	const tmux = makeTmux();
	const spawn = await tmux.spawnTab({
		cwd: REPO,
		label: "e2e dloop",
		piArgs: ["--session", file],
		envJson: { PI_TAB_ORCHESTRA_STATE_ROOT: TMP, PI_TAB_ORCHESTRA_REGISTRY: join(TMP, "tabs.json"), PI_TAB_ORCHESTRA_MAILBOX: MAILBOX, PI_PPS_EVENTS_PROJECT: "e2e-dloop-junk" },
	});
	if (!spawn.ok || !spawn.windowId) throw new Error("spawn failed: " + JSON.stringify(spawn));
	console.log("spawned:", spawn.windowId);

	try {
		// 3. Spawned tab declared + alive: ctl snapshot exists with pid/startedTicks,
		//    and the proc declaration points at this session (U1 acceptance shape).
		const ctlDir = join(TMP, "ctl");
		await waitUntil(() => existsSync(ctlDir) && readdirSync(ctlDir).some((n) => n.endsWith(".status.json")), 20_000, "ctl snapshot");
		const snapName = readdirSync(ctlDir).find((n) => n.endsWith(".status.json"))!;
		const snap = JSON.parse(readFileSync(join(ctlDir, snapName), "utf8")) as { sessionId?: string; pid?: number; startedTicks?: string };
		if (!snap.sessionId || !snap.pid || !snap.startedTicks) throw new Error("spawned tab snapshot lacks the declaration");
		if (snap.sessionId !== tabSessionId) throw new Error(`snapshot sessionId ${snap.sessionId} != expected ${tabSessionId}`);
		const decl = JSON.parse(readFileSync(join(TMP, "proc", `${snap.pid}.json`), "utf8")) as { currentSession?: string };
		if (decl.currentSession !== tabSessionId) throw new Error("proc declaration does not point at the spawned session");
		console.log("step 1 OK: spawned tab declared + alive (pid", snap.pid, ")");

		// 4. Kickoff (task book) consumed at first session_start: write a task
		//    book BEFORE the tab starts? Too late - the tab is already up. Use
		//    the tab_message path (task:false) as the kickoff-equivalent for the
		//    startup face, and a task book for the idle face below. Actually the
		//    cleanest kickoff consumption proof: the extension consumed nothing
		//    at startup (empty mailbox); we drive the full second-message loop.
		//    For the kickoff face, write the task book and wait for the POLL
		//    claim (the tab is idle; the poll tick claims within seconds).
		const mailbox = MAILBOX;
		const kickoff = writeDownlink(mailbox, {
			targetSessionId: tabSessionId,
			sender: { label: "e2e-dispatcher", project: REPO, sessionId: "00000000-0000-0000-0000-000000000000" },
			text: "E2E-KICKOFF: task book for the delivery loop smoke (do nothing; end turn).",
			task: true,
			at: new Date().toISOString(),
		});
		console.log("kickoff written:", kickoff.id);
		// Birth discipline (generalized rule, design 5.3): the dispatcher writes
		// the file and the birth in the same act. Without it the ledger replay
		// anchors the chain at the claim face (WRITTEN->ACCEPTED), the derive
		// reports QUEUED, and settleLandedInTick's state gate never fires - the
		// exact 180s LANDED-timeout shape the U3 run recorded twice.
		recordBirth(kickoff.id, "spawn", "agent:e2e-dispatcher", { stateRoot: TMP, reached: "WRITTEN" });
		// The poll tick claims + injects while idle. Injection observable =
		// the ledger ACCEPTED transition (only written after consumption).
		await waitUntil(() => hasTransition(kickoff.id, "WRITTEN", "ACCEPTED"), 60_000, "kickoff claimed + injected (ACCEPTED)");
		console.log("step 2 OK: kickoff consumed by the idle tab (WRITTEN->ACCEPTED)");

		// 5. The tab goes idle (it was already idle; the injected turn ends
		//    without a model call only if pi decides so - in practice the task
		//    book starts a turn. Wait for the turn to settle, then LANDED.)
		//    LANDED = the accept text appears in the session entries.
		await waitUntil(() => hasTransition(kickoff.id, "ACCEPTED", "LANDED"), 180_000, "kickoff LANDED");
		console.log("step 3 OK: kickoff LANDED written by the tick");
		await waitUntil(() => hasTransition(kickoff.id, "LANDED", "SETTLED"), 60_000, "kickoff SETTLED");
		console.log("step 4 OK: kickoff SETTLED (input chain clean terminal)");
		if (listDownlinksFor(mailbox, tabSessionId).some((d) => d.id === kickoff.id)) {
			throw new Error("kickoff queue file still present after SETTLED");
		}
		console.log("step 5 OK: kickoff carrier removed");

		// 6. Second message via the tab_message path (task:false) while idle.
		const second = writeDownlink(mailbox, {
			targetSessionId: tabSessionId,
			sender: { label: "e2e-dispatcher", project: REPO, sessionId: "00000000-0000-0000-0000-000000000000" },
			text: "E2E-SECOND: appended message while idle (do nothing; end turn).",
			at: new Date().toISOString(),
		});
		console.log("second message written:", second.id);
		recordBirth(second.id, "message", "agent:e2e-dispatcher", { stateRoot: TMP, reached: "WRITTEN" });
		await waitUntil(() => hasTransition(second.id, "WRITTEN", "ACCEPTED"), 60_000, "second claimed + injected while idle");
		console.log("step 6 OK: second message claimed AND injected while idle (WRITTEN->ACCEPTED)");
		await waitUntil(() => hasTransition(second.id, "LANDED", "SETTLED"), 180_000, "second LANDED->SETTLED");
		console.log("step 7 OK: second message LANDED->SETTLED");
		// The carrier is removed by the confirmed-consume path.
		await waitUntil(() => !existsSync(downlinkPath(mailbox, second.id)), 30_000, "second carrier removed");
		console.log("step 8 OK: second carrier removed");

		// 7. Poison guard: the drain never auto-expires (no EXPIRED transitions
		//    written by the drain during the smoke window).
		const expired = [...deliveryEvents(kickoff.id), ...deliveryEvents(second.id)].filter((e) => e.to === "EXPIRED");
		if (expired.length > 0) throw new Error("drain wrote EXPIRED during the smoke (should not happen)");
		console.log("step 9 OK: no spurious EXPIRED from the drain");

		// 8. U3 obligation loop (H1, taskbook u3-obligation-events): the spawned
		//    tab's turn end wrote report-ready (unconditionally, worker included);
		//    the pending query = 1; report-acked closes it.
		const { pendingObligations, collectReportEvents } = await import("../domain/obligations.ts");
		await waitUntil(() => collectReportEvents(TMP).some((e) => e.type === "report-ready" && e.sessionId === tabSessionId), 120_000, "report-ready written at the tab's turn end");
		const ready = collectReportEvents(TMP).filter((e) => e.type === "report-ready" && e.sessionId === tabSessionId);
		const kickoffReady = ready.find((e) => e.dlId === kickoff.id);
		if (!kickoffReady) throw new Error("report-ready lacks the starting dlId (input chain not linked)");
		console.log("step 10 OK: report-ready written with dlId", kickoffReady.dlId, "kind", kickoffReady.kind);
		let pending = pendingObligations(TMP).filter((o) => o.sessionId === tabSessionId);
		// Each injected message's turn end writes its own report-ready — two turns
		// in this smoke, so two pending obligations (one per dlId). The second
		// turn may settle a beat after the first is visible: wait, don't race.
		await waitUntil(() => pendingObligations(TMP).filter((o) => o.sessionId === tabSessionId).length === 2, 120_000, "both turns' report-ready visible");
		pending = pendingObligations(TMP).filter((o) => o.sessionId === tabSessionId);
		if (pending.length !== 2) throw new Error(`pending obligations = ${pending.length}, expected 2 (one per injected turn)`);
		console.log("step 11 OK: pending query = 2 (turnIds", pending.map((o) => o.turnId).join(", ") + ")");
		const kickoffPending = pending.find((o) => o.dlId === kickoff.id);
		if (!kickoffPending) throw new Error("pending obligations lack the kickoff dlId (input chain not linked)");
		// Ack through the same face the PM uses: emit the report-acked event bound
		// to the same turnId (tab_ack's write face).
		const { emitEvent } = await import("../core/events.ts");
		for (const o of pending) {
			emitEvent({
				type: "report-acked", tab: "e2e dloop", sessionId: tabSessionId, turnId: o.turnId,
				disposition: "已交付", note: "e2e dloop ack", by: "e2e-dispatcher origin",
				}, { stateRoot: TMP });
		}
		pending = pendingObligations(TMP).filter((o) => o.sessionId === tabSessionId);
		if (pending.length !== 0) throw new Error(`pending obligations after ack = ${pending.length}, expected 0`);
		console.log("step 12 OK: report-acked written; pending = 0");
		console.log("E2E-DLOOP-OK");
	} finally {
		try { await tmux.killTab(spawn.windowId!); } catch { /* best effort */ }
		// The production PM's auto-adopt ticker adopted this run's spawned window
		// as a bare row mid-run (three consecutive failures, 2026-12-11); the
		// smoke owns its own windows' disposition - remove exactly that row.
		if (spawn.windowId) removeBareRowsForWindows([spawn.windowId]);
	}
}

main()
	.catch((err) => {
		console.error("E2E-DLOOP-FAILED:", err);
		process.exitCode = 1;
	})
	.finally(() => {
		assertProductionRegistryUnchanged(prodRowsBefore);
		assertProductionLedgerUnchanged(prodDeliveryIdsBefore);
		rmSync(TMP, { recursive: true, force: true });
	});
