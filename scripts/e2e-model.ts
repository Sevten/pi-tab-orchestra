/**
 * Manual e2e for tab model selection: dispatches a real tab via dispatchToTab
 * with plan.model, waits for pi readiness, and verifies the spawned pi
 * process actually runs with --model (ps args) — model-of-record proof.
 * Run: node scripts/e2e-model.ts
 */
import { makeTmux } from "../infra/tabs.ts";
import { dispatchToTab, prepareSession } from "../dispatch/dispatch.ts";
import { openRegistry } from "../domain/ownership.ts";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";

const MODEL = process.argv[2] ?? "deepseek-flash";
const tmp = mkdtempSync("/tmp/pps-e2e-model-");
const tmux = makeTmux();
const registry = openRegistry(`${tmp}/tabs.json`);

// prepare a session file in a scratch "project" dir
const plan = {
	mode: "clean" as const,
	targetCwd: tmp,
	briefing: "smoke: reply with the output of printf '%s/%s\\n' \"$PI_PROVIDER\" \"$PI_MODEL\" then return_project",
	model: MODEL,
};
const prepared = prepareSession(plan, "/tmp");

const out = await dispatchToTab(
	{
		tmux: tmux as never,
		registry,
		tabs: [],
		origin: { cwd: "/tmp", sessionId: "smoke-origin" },
		maxTabs: 5,
		mailboxDir: tmp,
	},
	plan,
);
console.log("dispatch:", out);
if (!out.ok) process.exit(1);

// wait for pi to be the foreground process, then check its argv
await new Promise((r) => setTimeout(r, 8000));
const panes = await new Promise<string>((resolve) => {
	execFile("tmux", ["list-panes", "-a", "-F", "#{pane_id}"], (e, so) => resolve(String(so ?? "")));
});
for (const pane of panes.trim().split("\n")) {
	if (!pane) continue;
	const ps = await new Promise<string>((resolve) => {
		execFile("tmux", ["display-message", "-p", "-t", pane, "#{pane_pid}"], (e, so) => {
			const pid = String(so ?? "").trim();
			if (!pid) return resolve("");
			execFile("ps", ["-o", "args=", "-p", pid], (_e2, so2) => resolve(String(so2 ?? "")));
		});
	});
	if (ps.includes("pi ")) console.log("pane", pane, "foreground:", ps.trim());
}

// direct evidence: find the pi process that has --model MODEL on its argv
const all = await new Promise<string>((resolve) => {
	execFile("ps", ["-eo", "args="], (_e, so) => resolve(String(so ?? "")));
});
const hit = all
	.split("\n")
	.find((l) => l.includes("pi") && l.includes("--model") && l.includes(MODEL));
console.log(hit ? `PASS: pi process running with --model ${MODEL}: ${hit.trim()}` : "FAIL: no pi process with --model");
rmSync(tmp, { recursive: true, force: true });
process.exit(hit ? 0 : 1);
