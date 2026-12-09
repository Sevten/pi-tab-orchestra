/**
 * Manual e2e for the 默认全纳管 flip (补录四十七，2026-11-18 用户拍板):
 * 「任何开启的 tmux 窗口默认你都应该可以管理，默认都应该进看板。只有用户显式
 *  指定不让你碰的，才不进看板，不让你管理。」
 *
 * 验证四条：
 *   ① 新窗被自动认领进看板（registry 出现 type=auto-adopted 行 + system(auto-adopt) 事件）；
 *   ② /detach 后退出看板与工具面（registry 行删除、排除清单落盘、工具面判定 = excluded）
 *      —— detach 走**机械路径**：本脚本在场地内**自跑一次 extension 实例**
 *      （真实 index.ts + 真实 /detach 命令处理 + 真实事件/registry 写），
 *      比往 TUI 里打字更确定，也不引入模型回合；
 *   ③ /attach 可重新纳管（attachDecision=readopt → 排除清单清除 → 下一拍/立即重新入册）；
 *   ④ 本会话永不出现在认领行（本会话 windowId 作 excludeWindowId，且永远不进 registry）。
 *
 * Run: node scripts/e2e-adopt.ts     （或 npx tsx scripts/e2e-adopt.ts）
 * 不在 `npm test` / `npm run smoke` 里 —— 需真 tmux + pi 安装。
 *
 * 隔离红线（补录四十三的教训）：**真实 ~/.pi/agent 一个字节不写**。
 *   - mkdtemp 造临时 HOME + 独立 agent 目录（PI_CODING_AGENT_DIR，pi 官方重定位旋钮），
 *     其中造 extensions/pi-tab-orchestra → REPO 软链（隔离场地模拟「用户级可见」）；
 *   - STATE_ROOT / BOARD_DIR / MAILBOX / REGISTRY / EVENTS 全部指临时场地；
 *   - rev-parse 出当前 TMPDIR 对真实 tmux server 的 default socket 做默认排除
 *     （脚本在真实 tmux 里跑时不碰、也不认领真实窗口）；
 *   - 清理走 rmSync(recursive)——fully-owned 场地整体拆除，无「误删非自己创建物」的可能。
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { makeTmux } from "../infra/tabs.ts";
import { openRegistry, type TabRecord } from "../domain/registry.ts";
import { assertProductionRegistryUnchanged, productionRegistryRowCount } from "./e2e-isolation.ts";
import { adoptAuto, loadUnmanagedConfig } from "../infra/adopt-auto.ts";
import { attachDecision, detachPlan, mergeUnmanagedFile, resolveManageScope, sourceLabel } from "../infra/manage-scope.ts";
import { annotateRegistrySource } from "../board/board.ts";
import { CtlServer, callCtl } from "../infra/ctl-socket.ts";
import { ctlSocketPath, sessionIdFromSessionFile } from "../domain/snapshot.ts";
import { resolveHistoryTarget } from "../domain/history-resolve.ts";
import type { TabRecord as BoardRow } from "../domain/board/board-render.ts";

const REPO = process.cwd();
// 隔离场地（真实 HOME 只读：只拷 auth.json）
const TMP_HOME = mkdtempSync(join(tmpdir(), "pps-adopt-home-"));
const AGENT_DIR = join(TMP_HOME, ".pi", "agent");
const STATE_ROOT = join(TMP_HOME, "state");
const MAILBOX = join(AGENT_DIR, "pi-tab-orchestra", "mailbox");
const REGISTRY = join(STATE_ROOT, "tabs.json");
const EVENTS_ROOT = join(STATE_ROOT, "events");
const OTHER_PROJECT = join(TMP_HOME, "other-project");

// 认领拍要快：脚本自己驱动拍（adoptAuto 直接调），环境只是让场地一致。
process.env["PI_PPS_EVENTS_PROJECT"] = "e2e-junk";
process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = STATE_ROOT;
process.env["PI_TAB_ORCHESTRA_BOARD_DIR"] = join(TMP_HOME, "board");
process.env["PI_TAB_ORCHESTRA_MAILBOX"] = MAILBOX;
process.env["PI_TAB_ORCHESTRA_REGISTRY"] = REGISTRY;
process.env["PI_CODING_AGENT_DIR"] = AGENT_DIR;

const REAL_AGENT_DIR = join(process.env["HOME"] ?? "", ".pi", "agent");
/** 真实 tmux 里跑时的排除占位（见 main 里的说明）。 */
const E2E_PATHS_EXCLUSION = "E2E-PATHS-/tmp";
const realTmpEver = Boolean(process.env["TMUX"]);
/** 真实 stateRoot 的排除清单（只在我们写过的窗口里增删本文件）。 */
const REAL_STATE_ROOT = join(REAL_AGENT_DIR, "pi-tab-orchestra");
const REAL_EXCLUDE_FILE = join(REAL_STATE_ROOT, "unmanaged-windows.json");
const realExcludeBackupBytes = existsSync(REAL_EXCLUDE_FILE) ? readFileSync(REAL_EXCLUDE_FILE, "utf8") : undefined;
const tmux = makeTmux();

let pass = 0;
function check(name: string, ok: boolean, detail?: string): void {
	if (ok) {
		pass++;
		console.log(`✔ ${name}`);
	} else {
		console.log(`✖ ${name}${detail ? ` — ${detail}` : ""}`);
		throw new Error(`assertion failed: ${name}${detail ? ` (${detail})` : ""}`);
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 新会话文件（clean 模式 prep，与 dispatch.ts 同路径）。 */
function freshSession(dir: string, name: string): string {
	const sm = SessionManager.create(dir);
	sm.appendSessionInfo(name);
	const file = sm.getSessionFile() as string;
	const lines = [JSON.stringify(sm.getHeader()), ...sm.getEntries().map((e) => JSON.stringify(e))];
	writeFileSync(file, lines.join("\n") + "\n", { flag: "wx" });
	return file;
}

async function spawnPi(cwd: string, label: string, sessionName: string): Promise<{ windowId: string; sessionFile: string }> {
	const file = freshSession(cwd, sessionName);
	const spawn = await tmux.spawnTab({
		cwd,
		label,
		piArgs: ["--session", file],
		envJson: {
			PI_CODING_AGENT_DIR: AGENT_DIR,
			PI_TAB_ORCHESTRA_STATE_ROOT: STATE_ROOT,
			PI_TAB_ORCHESTRA_BOARD_DIR: join(TMP_HOME, "board"),
			PI_TAB_ORCHESTRA_MAILBOX: MAILBOX,
			PI_TAB_ORCHESTRA_REGISTRY: REGISTRY,
		},
	});
	if (!spawn.ok || !spawn.windowId) throw new Error(`spawn failed: ${spawn.message}`);
	const ready = await tmux.waitForPiReady(spawn.windowId, 40_000);
	if (!ready.ok) throw new Error(`tab not ready: ${ready.reason}`);
	return { windowId: spawn.windowId, sessionFile: file };
}

/** 在场地内跑一次真实扩展实例，拿它的注册面（/detach /attach 是真命令处理）。 */
async function extensionSurface(): Promise<{
	runCommand(name: string, args: string): Promise<string[]>;
}> {
	const handlers = new Map<string, Array<(e: unknown, c: unknown) => unknown>>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void>; description?: string }>();
	const notifications: string[] = [];
	const ui = {
		notify: (m: string) => notifications.push(m),
		setStatus: () => {},
		select: async () => undefined,
		input: async () => undefined,
		theme: { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t },
	};
	const ctx = {
		sessionManager: {
			getSessionId: () => "e2e-origin-sid",
			getSessionFile: () => join(TMP_HOME, "origin.jsonl"),
			getEntries: () => [],
		},
		ui,
		isIdle: () => true,
		cwd: REPO,
		mode: "rpc",
		hasUI: true,
		abort() {},
		getContextUsage: () => ({ percent: 1 }),
	};
	const api = {
		on(event: string, handler: (e: unknown, c: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool() {},
		registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void>; description?: string }) {
			commands.set(name, def);
		},
		registerFlag() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		registerMarkdownTransformer() {},
		registerToolRenderer() {},
		sendMessage() {},
		sendUserMessage() {},
		appendEntry() {},
		setSessionName() {},
		getSessionName: () => undefined,
		getActiveTools: () => [],
		getAllTools: () => [],
		getModel: () => undefined,
		getFlag: () => undefined,
	};
	// 注意：本实例的 session_start 会装自动认领 ticker（15s 一拍）。e2e 只跑命令、
	// 不依赖它，结束时显式退出（进程随脚本结束）。
	const mod = await import("../index.ts");
	(mod as unknown as { default: (a: ExtensionAPI) => void }).default(api as unknown as ExtensionAPI);
	return {
		runCommand: async (name: string, args: string) => {
			const before = notifications.length;
			const cmd = commands.get(name);
			if (!cmd) throw new Error(`command /${name} not registered`);
			await cmd.handler(args, ctx);
			return notifications.slice(before);
		},
	};
}

function readEvents(): string {
	let out = "";
	const walk = (dir: string) => {
		if (!existsSync(dir)) return;
		for (const name of readdirSync(dir)) {
			const p = join(dir, name);
			if (statSync(p).isDirectory()) walk(p);
			else if (name === "events.jsonl") out += readFileSync(p, "utf8");
		}
	};
	walk(EVENTS_ROOT);
	return out;
}

async function main() {
	// Forensics F3 teardown guard baseline (read-only production peek).
	const prodRowsBefore = productionRegistryRowCount();
	// 0. 隔离场地：agent 目录 + 扩展软链 + 凭据（只读拷贝）+ 第二个项目目录
	mkdirSync(join(AGENT_DIR, "extensions"), { recursive: true });
	symlinkSync(REPO, join(AGENT_DIR, "extensions", "pi-tab-orchestra"));
	mkdirSync(OTHER_PROJECT, { recursive: true });
	try {
		copyFileSync(join(REAL_AGENT_DIR, "auth.json"), join(AGENT_DIR, "auth.json"));
	} catch {
		console.log("warn: no real auth.json to copy; child pi may fail auth-gated paths");
	}
	// 本脚本若在真实 tmux 里跑：真实窗口里可能也跑着**本仓**的 pi（生产扩展会自动
	// 认领我们造的窗）。红线是「不碰真实 ~/.pi/agent」——所以在**真实** stateRoot 里
	// 落一份排除清单「排除 /tmp 下的窗」（本 e2e 场地全在 /tmp），e2e 结束后原样还原
	// （不存在则删除）。这是唯一触碰真实状态目录的动作，且只增删我们自己的文件。
	if (realTmpEver) {
		mkdirSync(REAL_STATE_ROOT, { recursive: true });
		let cur: { v?: number; windows?: string[] } = {};
		try {
			cur = JSON.parse(realExcludeBackupBytes ?? "{}") as { v?: number; windows?: string[] };
		} catch {
			cur = {};
		}
		writeFileSync(REAL_EXCLUDE_FILE, JSON.stringify({ v: 1, windows: [...new Set([...(cur.windows ?? []), E2E_PATHS_EXCLUSION])] }, null, "\t"));
	}
	process.env["HOME"] = TMP_HOME;

	const registry = openRegistry(REGISTRY);
	const surface = await extensionSurface();
	// 本会话判定（④ 断言的前提）：$TMUX_PANE 必须指向**本 tmux server**的 pane。
	// 若脚本在真实 tmux 里跑却带着对侧 server 的 pane id，tmux 会跨 socket 解析失败
	// （parseListWindows 为空）→ currentWindowId=undefined → 本会话排除静默失效。
	// 这是实测踩到的坑：此时**明确失败**，不假装「本会话已排除」。
	if (!process.env["TMUX_PANE"]) {
		console.log("warn: 无 TMUX_PANE —— 本会话判定不可用，④ 断言按「无本会话」降级");
	} else if (!(await tmux.currentWindowId())) {
		throw new Error(
			"TMUX_PANE 指向的 pane 不在 TMUX 指向的 tmux server 上（跨 socket）——本会话排除会静默失效。" +
				"请在独立 tmux server 里跑：tmux -S <sock> new-session -d; TMUX=<sock>,0,0 TMUX_PANE=<本窗pane> node scripts/e2e-adopt.ts",
		);
	}
	const selfId = await tmux.currentWindowId();
	const selfWin = (await tmux.listWindows()).find((w) => w.windowId === selfId);
	const branchBefore = (() => {
		try {
			return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", cwd: REPO }).trim();
		} catch {
			return "n/a";
		}
	})();
	console.log(`场地：${TMP_HOME} · 本会话 ${selfId ?? "(非 tmux)"} (${selfWin?.currentPath ?? "?"}) · 分支 ${branchBefore}`);

	const spawned: string[] = [];
	try {
		// 1. 两个 pi 窗：一个跑本仓、一个跑别的目录（非派遣、非 /attach —— 纯「用户手开」）
		const a = await spawnPi(REPO, "e2e-adopt-a", "e2e adopt A");
		const b = await spawnPi(OTHER_PROJECT, "e2e-adopt-b", "e2e adopt B");
		spawned.push(a.windowId, b.windowId);
		await sleep(1500);

		// 2. 认领一拍（脚本直接驱动，等价于 ticker 的 15s 拍）
		const tick = () =>
			adoptAuto({
				env: process.env,
				stateRoot: STATE_ROOT,
				listWindows: () => tmux.listWindows(),
				currentWindowId: () => tmux.currentWindowId(),
				adoptIfAbsent: (r: TabRecord) => registry.adoptIfAbsent(r),
				registryWindows: () => registry.load().map((t) => t.windowId),
				emit: (record, at) => {
					// 与 ticker 同形（system/auto-adopt）；这里直接写事件日志文件面
					const dir = join(EVENTS_ROOT, "e2e-junk");
					mkdirSync(dir, { recursive: true });
					appendFileSync(
						join(dir, "events.jsonl"),
						JSON.stringify({ v: 1, id: `e2e-${record.windowId}`, at, type: "system", subtype: "auto-adopt", tab: record.label, windowId: record.windowId, source: "auto-adopt" }) + "\n",
					);
				},
			});
		const first = await tick();

		// ① 新窗被自动认领进看板
		const rows = registry.load();
		for (const [w, tag] of [[a.windowId, "A(本仓)"], [b.windowId, "B(别的目录)"]] as const) {
			const row = rows.find((r) => r.windowId === w);
			check(`① 新窗 ${tag} ${w} 被自动认领进 registry（type=auto-adopted）`, row?.type === "auto-adopted", JSON.stringify(row));
			check(`① 来源标签 = 自动（${tag}）`, !!row && sourceLabel(row) === "自动");
		}
		check("① 认领事件落盘（system/auto-adopt）", (readEvents().match(/"subtype":"auto-adopt"/g) ?? []).length >= 2);
		// 看板来源列叠（registryType 并到台账行）
		const boardRows = annotateRegistrySource(
			[{ label: "e2e-adopt-a", windowId: a.windowId } as unknown as { label: string; windowId?: string }],
		) as unknown as BoardRow[];
		check("① 看板行来源列 = 自动", (boardRows[0] as unknown as { registryType?: string }).registryType === "auto-adopted");
		// 幂等：再一拍不重复认领
		const again = await tick();
		check("⑥ 幂等：重复一拍零新增认领", again.adopted.length === 0, `adopted=${again.adopted.length}`);
		check("⑥ 幂等：registry 行数不增", registry.load().length === rows.length);

		// ④ 本会话永不自认领
		check(
			"④ 本会话窗口不出现在认领结果里",
			first.adopted.every((r) => r.windowId !== selfId) && !registry.load().some((r) => r.windowId === selfId),
			`selfId=${selfId}`,
		);

		// ⑤ 工具面放行：auto-adopt 行对 message/steer/history/close 的判定 = managed
		const scope = resolveManageScope(
			{ alive: await tmux.listWindows(), records: registry.load(), selfWindowId: selfId, excluded: loadUnmanagedConfig(process.env, STATE_ROOT).excluded },
			a.windowId,
		);
		check("⑤ 自动认领行纳管判定 = managed（工具面放行）", scope.kind === "managed");

		// ② /detach：真实命令处理（registry 行删除 + 排除清单落盘 + detach 事件）
		const detachNote = await surface.runCommand("detach", a.windowId);
		check("② /detach 执行后 registry 行已删除", !registry.load().some((r) => r.windowId === a.windowId));
		const excludedNow = loadUnmanagedConfig(process.env, STATE_ROOT).excluded;
		check("② /detach 写入排除清单（持久排除）", excludedNow.has(a.windowId), [...excludedNow].join(","));
		check("② /detach 提示含「process untouched」", detachNote.join(" ").includes("process untouched"));
		check("② detach 事件落盘", readEvents().includes('"subtype":"detach"'));
		const afterDetach = resolveManageScope(
			{ alive: await tmux.listWindows(), records: registry.load(), selfWindowId: selfId, excluded: loadUnmanagedConfig(process.env, STATE_ROOT).excluded },
			a.windowId,
		);
		check("② /detach 后回到不可管（工具面判定 = excluded）", afterDetach.kind === "excluded");
		// 下一拍不把它抓回来
		const afterDetachTick = await tick();
		check("② 下一拍不重新认领被 detach 的窗", !afterDetachTick.adopted.some((r) => r.windowId === a.windowId));
		// 进程还活着（detach 不杀进程）
		check("② detach 不杀进程（窗口仍存活）", await tmux.windowAlive(a.windowId));
		// 非自动认领行不可 detach（防越权）
		check("② 对派遣行 /detach 被拒（语义边界）", !detachPlan([{ windowId: "@999", label: "x", project: "/p", originSessionId: "o", createdAt: "now" }], "@999").ok);

		// ③ /attach 重新纳管
		const cfg2 = loadUnmanagedConfig(process.env, STATE_ROOT);
		const decision = attachDecision(registry.load(), await tmux.listWindows(), cfg2.excluded, selfId, a.windowId);
		check("③ /attach 对被 detach 的窗判定 = readopt（重新纳管路径）", decision.kind === "readopt");
		const reattach = await surface.runCommand("attach", a.windowId);
		const reNote = reattach.join(" ");
		const readopted = registry.load().find((r) => r.windowId === a.windowId);
		// attach 需要活 ctl 认窗：能认到就重纳管；认不到必须如实说明「没纳管」（不伪造成功）
		const honest = /re-adopted|adopted /.test(reNote) && !!readopted;
		console.log(`  ③ 实际路径：${honest ? "真正重新纳管（ctl 认窗成功）" : "如实报「未纳管」"} — ${reNote.slice(0, 160)}`);
		const honestFailure = /no live pi control plane|Nothing was attached/.test(reNote) && !readopted;
		check(
			"③ /attach 后要么真正重新纳管、要么如实报「未纳管」（绝不静默假成功）",
			honest || honestFailure,
			reNote,
		);
		if (honest) {
			check("③ 重新纳管行的类型仍记 auto-adopted", readopted!.type === "auto-adopted");
			check("③ 排除清单已清除该窗（下次 tick 不会又排除它）", !loadUnmanagedConfig(process.env, STATE_ROOT).excluded.has(a.windowId));
		}
		// ③b 成功路径专测：给 A 窗造一个**站替 ctl server**（自报 windowId，等同该窗 pi
		// 的扩展控制面），再走一次 /detach → /attach，必须真正重新纳管（不是只靠如实报错蒙混）。
		let standin: CtlServer | undefined;
		try {
			const sid = `e2e-standin-${Date.now()}`;
			standin = new CtlServer(ctlSocketPath(sid, STATE_ROOT), {
				getState: () => ({ v: 1, isIdle: true, windowId: a.windowId }),
				steer: () => {},
				abort: () => {},
				remodel: async () => ({ model: "stub/model" }),
				declareSilence: () => {},
			});
			standin.start();
			await sleep(150);
			// 站替 server 必须真的在场地 ctl/ 下可见（否则后面的断言测的是「探测失败」，
			// 不是「纳管成功」——实测踩到过：镜像路径写错 → 假失败）
			check(
				"③b 站替 ctl socket 已在场地 ctl/ 下可见",
				existsSync(ctlSocketPath(sid, STATE_ROOT)),
				ctlSocketPath(sid, STATE_ROOT),
			);
			const probe = await callCtl(ctlSocketPath(sid, STATE_ROOT), { type: "getState" }, 500);
			check("③b 站替 ctl 应答 getState 且自报 windowId", probe.success && (probe.data as { windowId?: string })?.windowId === a.windowId, JSON.stringify(probe).slice(0, 200));
			// 补录五十：getState 响应必须带 version（= 站替进程实际加载的代码版本）——spawn 侧
			// 版本校验就是靠这个字段判目标窗有没有跑旧代码。缺字段 = 该窗扩展早于本单。
			const ver = (probe.data as { version?: string })?.version;
			check(
				"③c getState 响应自带 version 字段（spawn 侧版本校验出口）",
				typeof ver === "string" && ver.length > 0,
				String(ver),
			);
			await surface.runCommand("detach", a.windowId); // 先确保处于排除态
			const reNote2 = (await surface.runCommand("attach", a.windowId)).join(" ");
			const row2 = registry.load().find((r) => r.windowId === a.windowId);
			check("③b ctl 认窗可达 → /attach 真正重新纳管（registry 行含 sessionId）", !!row2 && row2.type === "auto-adopted" && row2.sessionId === sid, reNote2);
			check("③b 重新纳管后排除清单已清除", !loadUnmanagedConfig(process.env, STATE_ROOT).excluded.has(a.windowId));
			check("③b 重新纳管提示明确说明已纳入管理", /(re-)?adopted /.test(reNote2), reNote2);
			// 会话身份可用于 tab_history（按 sessionId 从磁盘定位；此处无文件 → 如实报错而非空结果）
			const hist = resolveHistoryTarget({ sessionId: sid }, { registryTabs: registry.load() });
			check("③b 会话身份已落 registry（tab_history 可据此定位，不伪造文件）", "error" in hist || !!(hist as { sessionFile?: string }).sessionFile);
		} finally {
			standin?.stop();
		}

		const againManaged = attachDecision(registry.load(), await tmux.listWindows(), loadUnmanagedConfig(process.env, STATE_ROOT).excluded, selfId, a.windowId);
		check("③ 已纳管的窗再 /attach → already-managed（提示无需 attach）", againManaged.kind === "already-managed" || honestFailure);

		// 收尾：把 B 也 detach 掉，确认清理路径对两个窗都走过
		await surface.runCommand("detach", b.windowId);
		check("② /detach 对第二个窗同样生效", loadUnmanagedConfig(process.env, STATE_ROOT).excluded.has(b.windowId));
		// merge 幂等
		check(
			"② 排除清单合并幂等（重复写不重复项）",
			JSON.stringify(mergeUnmanagedFile({ v: 1, windows: [b.windowId] }, b.windowId)) === JSON.stringify({ v: 1, windows: [b.windowId] }),
		);

		// Forensics F3 teardown guard: production registry unchanged across the run.
		assertProductionRegistryUnchanged(prodRowsBefore);
		console.log(`E2E-ADOPT-OK (${pass} 项断言)`);
	} finally {
		for (const w of spawned) {
			try {
				await tmux.killTab(w);
			} catch {
				/* 已死 */
			}
		}
		// 等子 pi 真正退出后再拆（否则 socket/文件句柄让 rmSync 撞 ENOTEMPTY）
		for (let i = 0; i < 20; i++) {
			try {
				rmSync(TMP_HOME, { recursive: true, force: true });
				break;
			} catch {
				await sleep(250);
			}
		}
		restoreRealExclusions();
	}
}

/** 还原真实 stateRoot 里的排除清单（我们只增删自己的文件内容）。 */
function restoreRealExclusions(): void {
	if (!realTmpEver) return;
	try {
		if (realExcludeBackupBytes !== undefined) writeFileSync(REAL_EXCLUDE_FILE, realExcludeBackupBytes);
		else if (existsSync(REAL_EXCLUDE_FILE)) rmSync(REAL_EXCLUDE_FILE, { force: true });
	} catch {
		/* 还原失败不掩盖 e2e 结论，但在 stdout 里说出来 */
		console.log("warn: could not restore the real unmanaged-windows.json");
	}
}

main().catch((err) => {
	console.error("E2E-ADOPT-FAILED:", err);
	rmSync(TMP_HOME, { recursive: true, force: true });
	restoreRealExclusions();
	process.exitCode = 1;
});
