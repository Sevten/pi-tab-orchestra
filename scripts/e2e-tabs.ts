/**
 * Manual e2e for the tmux layer (DESIGN-v2.md §10 step 5): spawns a real
 * pi TUI in a detached tmux session and drives it through tabs.ts.
 * Run: node scripts/e2e-tabs.ts
 * (Not part of `npm test` — needs tmux and a pi install; sends no model
 * request: paste lands in the composer without submitting.)
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, readdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTmux } from "../infra/tmux-adapter.ts";
import { execFileSync } from "node:child_process";
import { assertProductionRegistryUnchanged, productionRegistryRowCount, assertProductionLedgerUnchanged, productionDeliveryIds, removeBareRowsForWindows } from "./e2e-isolation.ts";

// Event + state isolation (2026-12-09): e2e fabrications must never reach the
// production state root (the dl-birth-unit leak taught this the hard way).
const TMP = mkdtempSync(join(tmpdir(), "pps-e2e-"));
process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = TMP;
process.env["PI_PPS_EVENTS_PROJECT"] ??= "e2e-junk";

const REPO = process.cwd();

function sh(cmd: string) {
	execFileSync("tmux", cmd.split(" "), { stdio: ["ignore", "pipe", "ignore"], env: process.env });
}

async function main() {
	// Forensics F3 teardown guard: the production registry row count must be
	// unchanged across this run (spawned windows carry the isolated state root).
	const prodRowsBefore = productionRegistryRowCount();
	// D-fix (U2 follow-up): the caller-side dispatch face (enqueue/ledger/queue
	// of THIS process) is isolated by the state-root override at the top; the
	// teardown assertion proves it - the production delivery ledger gains no
	// new ids even when the harness drives a real dispatch.
	const prodDeliveryIdsBefore = productionDeliveryIds();
	// 1. Fresh session file via the same path dispatch.ts uses (clean mode).
	const sm = SessionManager.create(REPO);
	sm.appendSessionInfo("e2e tab smoke");
	const header = sm.getHeader();
	const lines = [JSON.stringify(header), ...sm.getEntries().map((e) => JSON.stringify(e))];
	const file = sm.getSessionFile() as string;
	writeFileSync(file, lines.join("\n") + "\n", { flag: "wx" });
	console.log("session file:", file);

	// 2. Detached tmux server + window. The spawned pi carries the isolated
	// state root in its environment (forensics F3: an e2e window without it
	// extends the production registry - rows T8459/T8460 were exactly that leak).
	const tmux = makeTmux();
	const spawn = await tmux.spawnTab({
		cwd: REPO,
		label: "e2e smoke",
		piArgs: ["--session", file],
		envJson: { PI_TAB_ORCHESTRA_STATE_ROOT: TMP, PI_TAB_ORCHESTRA_REGISTRY: join(TMP, "tabs.json") },
	});
	console.log("spawn:", spawn);
	if (!spawn.ok || !spawn.windowId) throw new Error("spawn failed");

	// 3. Readiness: pane command leaves the shell, no trust dialog.
	const t0 = Date.now();
	const ready = await tmux.waitForPiReady(spawn.windowId, 30_000);
	console.log(`ready in ${Date.now() - t0}ms:`, ready);
	if (!ready.ok) throw new Error("not ready: " + ready.reason);

	// 4. Paste without submitting; the composer must contain the text.
	const ok = await tmux.sendText(spawn.windowId, "HELLO-FROM-E2E", false);
	console.log("paste sent:", ok);
	await new Promise((r) => setTimeout(r, 800));
	const pane = await tmux.readPane(spawn.windowId);
	const hit = pane.includes("HELLO-FROM-E2E");
	console.log("composer contains pasted text:", hit);

	// 5. U1 follow-up smoke (2026-12-10): the spawned tab's extension must have
	// gone through its real session_start - a snapshot exists (declared, alive
	// per the four-step primitive) and its proc declaration points at this
	// session. The dispatcher pre-claim bug made every dispatched tab a
	// bystander at birth: no snapshot, no declaration, no mailbox consumption.
	const ctlDir = join(TMP, "ctl");
	// Poll for the snapshot: the spawned tab's session_start writes it within a
	// second of readiness; a fixed sleep raced the flush on the first run.
	const deadline = Date.now() + 10_000;
	let snaps: string[] = [];
	while (Date.now() < deadline) {
		snaps = existsSync(ctlDir) ? readdirSync(ctlDir).filter((n) => n.endsWith(".status.json")) : [];
		if (snaps.length > 0) break;
		await new Promise((r) => setTimeout(r, 250));
	}
	if (snaps.length === 0) throw new Error("U1 smoke: spawned tab wrote no ctl snapshot (bystander at birth?)");
	const snap = JSON.parse(readFileSync(join(ctlDir, snaps[0]), "utf8")) as { sessionId?: string; pid?: number; startedTicks?: string };
	if (!snap.sessionId || !snap.pid || !snap.startedTicks) throw new Error("U1 smoke: snapshot lacks the pid declaration");
	const procDecl = join(TMP, "proc", `${snap.pid}.json`);
	if (!existsSync(procDecl)) throw new Error("U1 smoke: no proc declaration for the spawned tab's pid");
	const decl = JSON.parse(readFileSync(procDecl, "utf8")) as { currentSession?: string };
	if (decl.currentSession !== snap.sessionId) throw new Error("U1 smoke: proc declaration does not point at the spawned session");
	console.log("U1 smoke: spawned tab declared + alive (session", snap.sessionId.slice(0, 8), "pid", snap.pid, ")");

	// 6. Production leak guards (must hold after every assertion). The auto-adopt
	// ticker of any production process on this tmux server adopts the spawned
	// window into the PRODUCTION registry as a bare *-adhoc row mid-run; this
	// smoke owns the disposition of its own window and releases that row here.
	if (spawn.windowId) removeBareRowsForWindows([spawn.windowId]);
	assertProductionRegistryUnchanged(prodRowsBefore);
	assertProductionLedgerUnchanged(prodDeliveryIdsBefore);

	// 7. Cleanup.
	await tmux.killTab(spawn.windowId);
	const alive = await tmux.listWindows();
	console.log("windows after kill:", alive.length);

	if (!hit) throw new Error("paste did not reach the composer");
	console.log("E2E-OK");
}

main()
	.catch((err) => {
		console.error("E2E-FAILED:", err);
		process.exitCode = 1;
	})
	.finally(() => {
		rmSync(TMP, { recursive: true, force: true });
	});
