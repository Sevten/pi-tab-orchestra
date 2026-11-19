/**
 * 真机单验（前台门禁单，2026-11-19）：输出本进程所在 tmux 窗的前台探测与门禁判定，
 * 并用一次性 detached session 反证 session_attached=0 → detached 口径。
 * 人工观察输出；不进 npm test（需真 tmux server）。
 *
 * 用法：npx tsx scripts/fg-live-check.ts
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { execTmux, insideTmux } from "../infra/tabs.ts";
import { FOREGROUND_LIST_FORMAT, parseForegroundProbe, foregroundGateDecision } from "../domain/foreground.ts";

const sh = promisify(execFile);

const r = await execTmux(["list-windows", "-a", "-F", FOREGROUND_LIST_FORMAT]);
const probe = parseForegroundProbe(r.stdout, process.env.TMUX_PANE);
console.log("[本窗] insideTmux:", insideTmux(), "probe:", probe);
console.log("[本窗] decision:", foregroundGateDecision(probe));

await sh("tmux", ["new-session", "-d", "-s", "fg-gate-probe"]);
try {
	const r2 = await sh("tmux", ["list-windows", "-a", "-F", "#{session_name} #{pane_id} #{window_active} #{session_attached}"]);
	const line = r2.stdout.split("\n").find((l) => l.startsWith("fg-gate-probe "));
	if (!line) throw new Error("detached session 未找到");
	const [, , winActive, attached] = line.split(" ");
	const detachedProbe = { insideTmux: true, found: true, windowActive: winActive === "1", sessionAttached: Number(attached) >= 1 };
	console.log("[detached 反证] probe:", detachedProbe);
	console.log("[detached 反证] decision:", foregroundGateDecision(detachedProbe));
	if (foregroundGateDecision(detachedProbe).reason !== "detached") throw new Error("detached 口径不符");
	console.log("OK: detached 判定符合预期");
} finally {
	await sh("tmux", ["kill-session", "-t", "fg-gate-probe"]);
}
