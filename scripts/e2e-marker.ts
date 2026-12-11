/**
 * Manual e2e for the tab-side wiring: dispatch a tab with the env marker
 * (no kickoff, no model call) and verify the extension inside that pi
 * writes the enter breadcrumb into the session file at session_start.
 * Run: node scripts/e2e-marker.ts
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { removeBareRowsForWindows } from "./e2e-isolation.ts";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync, existsSync, unlinkSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homedir } from "node:os";
import { makeTmux } from "../infra/tmux-adapter.ts";

const REPO = process.cwd();
// 事件写入隔离（2026-11-11）：e2e 造数不得落生产事件日志（曾以 sender label "steward"
// 折入 origin 行，虚增出 N 至 414）。
process.env["PI_PPS_EVENTS_PROJECT"] ??= "e2e-junk";
const GLOBAL_EXT = join(homedir(), ".pi", "agent", "extensions", "pi-tab-orchestra");
const TMP = mkdtempSync(join(tmpdir(), "pps-marker-"));

async function main() {
	// 1. Temporarily install the extension user-level (real usage shape).
	// 软链消失单（2026-11-18 根因修复）：只在自己创建过软链时才允许拆除——
	// 旧实现无条件 unlinkSync(GLOBAL_EXT)，若软链已存在（真实用户级安装）
	// 会把生产软链静默删掉（2026-11-17 两次删链事故的元凶）。
	let weCreatedLink = false;
	// U4 (2026-12-11): when the installed user-level symlink does NOT point at
	// this worktree, re-point it for the run (and restore afterwards). The
	// spawned pi loads the extension from the user-level link; testing THIS
	// branch's code requires the link to resolve here.
	const savedLinkTarget = existsSync(GLOBAL_EXT) ? readlinkSync(GLOBAL_EXT) : undefined;
	if (savedLinkTarget !== REPO) {
		if (existsSync(GLOBAL_EXT)) unlinkSync(GLOBAL_EXT);
		symlinkSync(REPO, GLOBAL_EXT);
		weCreatedLink = true;
	}
	try {
		// 2. Fresh session file (clean-mode prep).
		const sm = SessionManager.create(REPO);
		sm.appendSessionInfo("e2e marker tab");
		const file = sm.getSessionFile() as string;
		const lines = [JSON.stringify(sm.getHeader()), ...sm.getEntries().map((e) => JSON.stringify(e))];
		writeFileSync(file, lines.join("\n") + "\n", { flag: "wx" });

		// 3. Spawn as a dispatched tab: identity lives in the registry row
		// (env marker retired 2026-11-22). sessionFile name carries the session
		// uuid so selfTabRecordBySession resolves the row in the spawned pi.
		const { openRegistry } = await import("../domain/registry.ts");
		const tmux = makeTmux();
		const sid = file.split("/").pop()!.replace(/\.jsonl$/, "").split("_").pop()!;
		openRegistry(join(TMP, "tabs.json")).upsert({
			windowId: "@e2e", label: "e2e-marker", project: REPO, createdAt: new Date().toISOString(),
			sessionFile: file, dispatched: true, reportTarget: "fake-origin-sid", mailbox: TMP,
		});
		process.env.PI_TAB_ORCHESTRA_REGISTRY = join(TMP, "tabs.json");
		const spawn = await tmux.spawnTab({
			cwd: REPO,
			label: "e2e marker",
			piArgs: ["--session", file],
			envJson: {
				// 身份单账本：tab 侧 selfTabRecordBySession 读 registry——测试隔离的
				// registry 路径必须显式传进子进程（父进程 env 不会自动继承）。
				PI_TAB_ORCHESTRA_REGISTRY: join(TMP, "tabs.json"),
				PI_TAB_ORCHESTRA_STATE_ROOT: join(TMP, "state"),
				PI_PPS_EVENTS_PROJECT: "e2e-junk",
			},
		});
		console.log("spawn:", spawn.ok, spawn.windowId);
		if (!spawn.ok || !spawn.windowId) throw new Error("spawn failed");

		const ready = await tmux.waitForPiReady(spawn.windowId, 30_000);
		console.log("ready:", ready.ok, ready.reason);
		if (!ready.ok) throw new Error("not ready");

		// 4. session_start runs during boot; give appendEntry a moment to flush.
		await new Promise((r) => setTimeout(r, 6000));
		const content = readFileSync(file, "utf8");
		const hit = content.includes("project-switch-enter") && content.includes("fake-origin-sid");
		console.log("enter breadcrumb in tab session file:", hit);
		if (!hit) console.log("file content:", content.slice(0, 2000));

		await tmux.killTab(spawn.windowId);
		// U4: release the bare auto-adopt row any production process made for this window.
		if (spawn.windowId) removeBareRowsForWindows([spawn.windowId]);
		if (!hit) throw new Error("enter breadcrumb missing");
		console.log("E2E-MARKER-OK");
	} finally {
		if (weCreatedLink && existsSync(GLOBAL_EXT)) unlinkSync(GLOBAL_EXT);
		if (savedLinkTarget !== undefined && savedLinkTarget !== REPO) symlinkSync(savedLinkTarget, GLOBAL_EXT);
		rmSync(TMP, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error("E2E-FAILED:", err);
	process.exitCode = 1;
});
