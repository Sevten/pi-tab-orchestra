/**
 * Smoke: SEAT-SINGLE-PM 路径 A（2026-11-16 拍板，含两工具方案改拍）。
 * 纯机械验证，无需真实 tmux / 模型调用：
 *  1. 同项目活正席（seat=pm）存在时，派遣路径 spawn 新管家席位被拒（branch 不可覆盖）；
 *  2. go（runRoute 无 message 形态）切焦点成功、零下行、返回显式声明。
 * Run: npx tsx scripts/smoke-seat-pm.ts
 */

import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchToTab } from "../dispatch/dispatch.ts";
import { openRegistry } from "../domain/ownership.ts";
import { runRoute } from "../tools/route.ts";
import { emptyEnvelopeError } from "../tools/route.ts";

const STATE = mkdtempSync(join(tmpdir(), "pps-smoke-seat-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
	console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failed++;
};

async function main() {
	// 1) 活正席存在 → 派遣路径 spawn 新管家席位被拒（branch 尝试覆盖仍被拒）
	const dir1 = join(STATE, "unique");
	const registry = openRegistry(`${dir1}/tabs.json`);
	registry.upsert({ windowId: "@1", label: "proj-a-pm", project: "/proj/a", seat: "pm", createdAt: "t" });
	const deps = {
		tmux: { spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%9", message: "" }), sendText: async () => true },
		registry,
		tabs: registry.load(),
		origin: { cwd: "/steward", sessionId: "steward-1" },
		maxTabs: 5,
		git: async () => null,
		mailboxDir: dir1,
	};
	const noBranch = await dispatchToTab(deps as never, { mode: "clean", targetCwd: "/proj/a", briefing: undefined });
	check("seat-unique: spawn rejected", !noBranch.ok && /project-manager seat/.test(noBranch.message), noBranch.message.slice(0, 80));
	const withBranch = await dispatchToTab(deps as never, { mode: "clean", targetCwd: "/proj/a", briefing: undefined, branch: "worktree /tmp/wt" });
	check("seat-unique: branch does NOT override", !withBranch.ok && /project-manager seat/.test(withBranch.message), withBranch.message.slice(0, 80));

	// 2) route 空信封被拒且指引 go
	check("route: empty envelope rejected, points to go", /\bgo\b/.test(emptyEnvelopeError()));

	// 3) go 纯切现场：焦点切换成功、零下行、显式声明
	const dir2 = mkdtempSync(join(tmpdir(), "pps-smoke-go-"));
	const calls: string[] = [];
	const routeOut = await runRoute(
		{
			tmux: {
				listWindows: async () => [
					{ windowId: "@self", paneId: "%1", index: 0, name: "steward", dead: false, active: true, currentCommand: "pi", currentPath: "/steward" },
					{ windowId: "@tgt", paneId: "%2", index: 1, name: "proj-a-pm", dead: false, active: false, currentCommand: "pi", currentPath: "/proj/a" },
				],
				focusTab: async (windowId: string) => {
					calls.push(windowId);
					return true;
				},
			},
			registry: {
				load: () => [
					{ windowId: "@self", label: "steward", project: "/steward", createdAt: "t" },
					{ windowId: "@tgt", label: "proj-a-pm", project: "/proj/a", seat: "pm", sessionId: "a-1", sessionFile: "/s/a.jsonl", createdAt: "t" },
				],
			},
			mailboxDir: dir2,
			self: { label: "steward", project: "/steward", sessionId: "steward-1", windowId: "@self" },
			now: () => new Date("2026-11-16T12:00:00.000Z"),
		} as never,
		{ target: "/proj/a" },
	);
	const noMail = readdirSync(dir2).filter((f) => f.startsWith("dl-")).length === 0;
	check("go: focus switched (single hop)", routeOut.ok && calls.join(",") === "@tgt");
	check("go: zero delivery", noMail);
	check(
		"go: explicit no-delivery declaration",
		routeOut.ok && /NO message was delivered/.test(routeOut.message) && /未投递任何消息/.test(routeOut.message),
	);

	console.log(failed === 0 ? "\nsmoke OK" : `\nsmoke FAILED (${failed})`);
	rmSync(STATE, { recursive: true, force: true });
	rmSync(dir2, { recursive: true, force: true });
	process.exit(failed === 0 ? 0 : 1);
}

void main();
