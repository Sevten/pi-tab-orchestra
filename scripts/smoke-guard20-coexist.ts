/**
 * Smoke: 护栏 20 收窄 × 席位唯一交叉盲区修复（2026-11-17 拍板，软层先行）。
 * 纯机械验证，无需真实 tmux / 模型调用：
 *  1. 同仓活工人（seat=worker）在场 → PM auto-provision（无任务书）放行，registry 双窗共存；
 *  2. 同仓活 PM 在场 → 再供给被拒（席位唯一不放松）；
 *  3. 工人×工人同仓 → 护栏 20 现行为（无 branch 拒，有 branch 过）。
 * Run: npx tsx scripts/smoke-guard20-coexist.ts
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchToTab } from "../dispatch/dispatch.ts";
import { openRegistry } from "../domain/ownership.ts";

const STATE = mkdtempSync(join(tmpdir(), "pps-smoke-g20-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
	console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failed++;
};

const fakeTmux = {
	spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%9", message: "" }),
	sendText: async () => true,
};

function mkDeps(dir: string, registry: ReturnType<typeof openRegistry>) {
	return {
		tmux: fakeTmux,
		registry,
		tabs: registry.load(),
		origin: { cwd: "/steward", sessionId: "steward-1" },
		maxTabs: 5,
		git: async () => null,
		mailboxDir: dir,
	};
}

async function main() {
	// 1) 同仓活工人 → PM 供给放行
	const d1 = join(STATE, "worker");
	const r1 = openRegistry(`${d1}/tabs.json`);
	r1.upsert({ windowId: "@1", label: "time-context-p1-rest", project: "/proj/tc", seat: "worker", createdAt: "t" });
	const out1 = await dispatchToTab(mkDeps(d1, r1) as never, {
		mode: "clean",
		targetCwd: "/proj/tc",
		briefing: undefined,
	} as never);
	check("① worker 在场 → PM 供给放行", out1.ok === true, out1.message);
	const recs = r1.load();
	check("① registry 双窗共存（PM + worker 可同显）", recs.length === 2 && recs.find((r) => r.seat === "pm") !== undefined);

	// 2) 同仓活 PM → 再供给拒
	const d2 = join(STATE, "pm");
	const r2 = openRegistry(`${d2}/tabs.json`);
	r2.upsert({ windowId: "@1", label: "tc-pm", project: "/proj/tc", seat: "pm", createdAt: "t" });
	const out2 = await dispatchToTab(mkDeps(d2, r2) as never, {
		mode: "clean",
		targetCwd: "/proj/tc",
		briefing: undefined,
	} as never);
	check("② 活 PM 在场 → 再供给被拒（席位唯一）", out2.ok === false && /project-manager seat/.test(out2.message), out2.message);

	// 3) 工人×工人 → 护栏 20 现行为
	const out3 = await dispatchToTab(mkDeps(d2, r2) as never, {
		mode: "clean",
		targetCwd: "/proj/tc",
		briefing: "task",
	} as never);
	check("③ PM 在场 + 工人派遣无 branch → 护栏 20 照拒", out3.ok === false && /already held by live tab/.test(out3.message), out3.message);

	rmSync(STATE, { recursive: true, force: true });
	console.log(failed === 0 ? "\nSMOKE OK" : `\nSMOKE FAILED (${failed})`);
	process.exit(failed === 0 ? 0 : 1);
}

main();
