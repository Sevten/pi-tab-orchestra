/**
 * Manual e2e for Phase 8 /handoff (DESIGN-final §7 Phase 8 验收):
 * spawns a real origin pi + target tab (state dirs isolated via env), drives
 * `/handoff <label>` in the origin TUI, and verifies the acceptance pair:
 *   ① the target tab received the brief ([handoff from dispatcher] marker
 *      lands in its session file);
 *   ② `/handoff back` produces a receipt in the origin pane whose header
 *      matches the mechanical expectation (tab_history sinceTurn+1).
 * Run: node scripts/e2e-handoff.ts
 * (Not part of `npm test` — needs tmux + a pi install; the injected brief
 * triggers one model turn in the target tab.)
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { basename } from "node:path";
import { makeTmux } from "../infra/tabs.ts";
import { openRegistry } from "../domain/ownership.ts";
import { sessionIdFromSessionFile } from "../domain/snapshot.ts";
import { readSessionReading, renderHistory } from "../domain/session-reader.ts";
import { readHandoff } from "../infra/handoff.ts";
import { buildReceiptHeader } from "../dispatch/templates.ts";

const REPO = process.cwd();
const TMP = mkdtempSync(join(tmpdir(), "pps-e2e-handoff-"));
const TARGET_PROJECT = join(TMP, "proj");
mkdirSync(TARGET_PROJECT, { recursive: true });
const STATE_ROOT = join(TMP, "state");

/** 隔离状态目录：只共享 tabs.json registry（用完 remove，reconcile 自愈）。 */
const ENV = {
	PI_PROJECT_SWITCHER_STATE_ROOT: STATE_ROOT,
	PI_PROJECT_SWITCHER_BOARD_DIR: join(TMP, "board"),
	PI_PROJECT_SWITCHER_MAILBOX: join(TMP, "mailbox"),
};

const tmux = makeTmux();
const LABEL = "e2e-handoff-target";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function freshSession(cwd: string) {
	const sm = SessionManager.create(cwd);
	sm.appendSessionInfo("e2e handoff smoke");
	const file = sm.getSessionFile() as string;
	writeFileSync(file, [JSON.stringify(sm.getHeader()), ...sm.getEntries().map((e) => JSON.stringify(e))].join("\n") + "\n", {
		flag: "wx",
	});
	return { file, id: sessionIdFromSessionFile(file) };
}

async function main() {
	// 1. Target tab: real pi in a scratch project, fresh session.
	const target = freshSession(TARGET_PROJECT);
	const t0 = await tmux.spawnTab({
		cwd: TARGET_PROJECT,
		label: LABEL,
		piArgs: ["--session", target.file],
		envJson: ENV,
	});
	if (!t0.ok || !t0.windowId) throw new Error("target spawn failed: " + t0.message);
	console.log("target window:", t0.windowId);
	process.env.E2E_T = t0.windowId!.slice(1);
	if (!(await tmux.waitForPiReady(t0.windowId, 90_000)).ok) {
		console.error("target screen:", await tmux.probeScreenState(t0.windowId));
		throw new Error("target not ready");
	}

	// Register the target like a dispatched tab would be (label is the /handoff key).
	const registry = openRegistry();
	registry.upsert({
		windowId: t0.windowId,
		label: LABEL,
		project: basename(TARGET_PROJECT),
		sessionFile: target.file,
		createdAt: new Date().toISOString(),
	});

	// 2. Origin: real pi in this repo, fresh session, same isolated env.
	const origin = freshSession(REPO);
	const o0 = await tmux.spawnTab({
		cwd: REPO,
		label: "e2e-handoff-origin",
		piArgs: ["--session", origin.file],
		envJson: ENV,
	});
	if (!o0.ok || !o0.windowId) throw new Error("origin spawn failed: " + o0.message);
	console.log("origin window:", o0.windowId);
	process.env.E2E_O = o0.windowId!.slice(1);
	if (!(await tmux.waitForPiReady(o0.windowId, 90_000)).ok) {
		console.error("origin screen:", await tmux.probeScreenState(o0.windowId));
		throw new Error("origin not ready");
	}

	try {
		// 3. Drive /handoff in the origin TUI; windowId 显式兑底（免歧义），
		// Enter 选中默认项（预览后的第一个选项 "send & swap"）。
		await tmux.sendText(o0.windowId, `/handoff ${t0.windowId}`);
		await sleep(1200);
		const { execFileSync: sh } = await import("node:child_process");
		sh("tmux", ["send-keys", "-t", o0.windowId, "Enter"], { stdio: "ignore" });
		console.log(`sent /handoff ${t0.windowId} + Enter`);

		// 4. Evidence ①: handoff record + brief lands in the target session file.
		let record = null as ReturnType<typeof readHandoff>;
		for (let i = 0; i < 20 && !record; i++) {
			await sleep(1000);
			record = readHandoff(STATE_ROOT, origin.id);
		}
		if (!record) throw new Error("no handoff record written");
		console.log("handoff record:", record);
		let briefSeen = false;
		for (let i = 0; i < 90 && !briefSeen; i++) {
			await sleep(2000);
			try {
				briefSeen = readFileSync(target.file, "utf8").includes("[handoff from dispatcher");
			} catch {
				/* file not flushed yet */
			}
		}
		console.log("brief reached target session file:", briefSeen);
		if (!briefSeen) throw new Error("brief never reached the target's session file");

		// 5. Evidence ②: /handoff back in the origin — receipt vs mechanical expectation.
		await sleep(1500);
		await tmux.sendText(o0.windowId, "/handoff back");
		await sleep(3000);
		const pane = await tmux.readPane(o0.windowId);
		const receiptSeen = pane.includes("[handoff receipt]");
		console.log("receipt shown in origin pane:", receiptSeen);

		const reading = readSessionReading(target.file);
		const turns = Math.max(0, reading.totalRounds - record.sinceTurn);
		const expectedHeader = buildReceiptHeader({
			label: record.label,
			project: record.project,
			sinceTurn: record.sinceTurn,
			at: record.at,
			turns,
		});
		// TUI 会折行+边框字符，比对先归一化（去边框、压空白）
		const norm = (s: string) => s.replace(/[│┃┌┐└┘─═]/g, "").replace(/\s+/g, " ").trim();
		const headerSeen = norm(pane).includes(norm(expectedHeader).slice(0, 80));
		const incremental = renderHistory(reading, { view: "messages", fromTurn: record.sinceTurn + 1, tail: 20 });
		const receiptMatchesHistory = incremental.text.includes("[handoff from dispatcher");
		console.log("receipt header matches:", headerSeen, "| receipt增量含交接轮:", receiptMatchesHistory);
		console.log("expected header:", expectedHeader);
		console.log("--- origin pane tail ---");
		console.log(pane.split("\n").slice(-40).join("\n"));

		if (!receiptSeen || !headerSeen || !receiptMatchesHistory) throw new Error("receipt verification failed");
		console.log("E2E-OK");
	} finally {
		// 6. Cleanup: kill both e2e windows, drop registry records, remove tmp.
		for (const id of [t0.windowId, o0.windowId]) {
			if (!id) continue;
			try {
				console.error(`--- pane ${id} on exit ---`);
				console.error(await tmux.readPane(id));
				const { execFileSync: shx } = await import("node:child_process");
				console.error(`--- scrollback ${id} ---`);
				console.error(shx("tmux", ["capture-pane", "-p", "-S", "-300", "-t", id], { encoding: "utf8" }));
			} catch {
				/* window already gone */
			}
			try {
				await tmux.killTab(id);
			} catch {
				/* window already gone */
			}
		}
		registry.remove(t0.windowId!);
		try {
			registry.remove(o0.windowId!);
		} catch {
			/* origin record was never registered — fine */
		}
		rmSync(TMP, { recursive: true, force: true });
	}
}

main().catch(async (err) => {
	console.error("E2E-FAIL:", err);
	// 保留现场供人工检查：把两个窗格各拓一份再清理
	try {
		for (const id of ["@" + String(process.env.E2E_T ?? ""), "@" + String(process.env.E2E_O ?? "")]) {
			if (id === "@") continue;
			console.error(`--- pane ${id} ---`);
			console.error(await makeTmux().readPane(id));
		}
	} catch {
		/* panes gone */
	}
	rmSync(TMP, { recursive: true, force: true });
	process.exit(1);
});
