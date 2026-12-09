/**
 * Manual e2e for the tmux layer (DESIGN-v2.md §10 step 5): spawns a real
 * pi TUI in a detached tmux session and drives it through tabs.ts.
 * Run: node scripts/e2e-tabs.ts
 * (Not part of `npm test` — needs tmux and a pi install; sends no model
 * request: paste lands in the composer without submitting.)
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTmux } from "../infra/tmux-adapter.ts";
import { execFileSync } from "node:child_process";
import { assertProductionRegistryUnchanged, productionRegistryRowCount } from "./e2e-isolation.ts";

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
		envJson: { PI_TAB_ORCHESTRA_STATE_ROOT: TMP },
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

	// 6. Production-registry leak guard (must hold after every assertion).
	assertProductionRegistryUnchanged(prodRowsBefore);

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
