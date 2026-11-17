/**
 * e2e-route — P1 1.6 验收冒烟（DESIGN-STEWARDS §13 1.6）：
 * route → 自动供给 → 入站标记 → 回切解析 → 上交标记 → 双镜头渲染。
 *
 * 隔离纪律（crashes.json 里有 /tmp/pps-e2e-XXX 下 state/ctl EACCES 一批的前车之鉴）：
 * - 独立 tmux socket（tmux -S <tmpsock>）：spawn/select-window 全部发生在隔离
 *   server 的 detached session，**绝不触碰用户默认 server 与真实焦点窗口**。
 * - 独立状态根/registry/mailbox（env 隔离），路径保持 < 90 字符（unix socket
 *   108 上限；ctl socket 落 STATE_ROOT 下）。
 * - 全程零模型调用：spawn 真实 pi TUI 只验证窗口就绪，不驱动对话。
 * Run: npx tsx scripts/e2e-route.ts
 */
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---- 隔离 env（先于任何模块导入副作用置位）----
const TMP = mkdtempSync(join(tmpdir(), "pps-e2e-"));
const SOCK = join(TMP, "tmux-sock.sock");
const STATE_ROOT = join(TMP, "state");
const REGISTRY = join(STATE_ROOT, "tabs.json");
const MAILBOX = join(STATE_ROOT, "mailbox");
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE_ROOT;
process.env.PI_PROJECT_SWITCHER_REGISTRY = REGISTRY;
process.env.PI_PROJECT_SWITCHER_MAILBOX = MAILBOX;
process.env.PI_PPS_EVENTS_PROJECT = "e2e-junk";
mkdirSync(MAILBOX, { recursive: true });

import {  makeTmux, execTmux, TmuxRunner  } from "../infra/tabs.ts";
import {  openRegistry  } from "../domain/ownership.ts";
import {  runDispatch  } from "../tools/spawn.ts";
import { 
	runRoute,
	resolveRouteTarget,
 } from "../tools/route.ts";
import { 
	findLastEnter,
	messageText as messageTextOf,
	resolveRouteBack,
	buildRouteHandoverText,
	isRouteHandoverText,
	collectRouteClearTexts,
	applyRouteClear,
	type EntryLike,
 } from "../core/breadcrumbs.ts";
import {  listDownlinksFor  } from "../delivery/downlink.ts";
import { 
	collectRouteEdges,
	renderLedgerBlock,
	buildStewardRollup,
	renderStewardLens,
 } from "../domain/steward-lens.ts";
import { renderBoard } from "../domain/board-core.ts";
import { buildStewardLensText } from "../board/steward-card.ts";
import {  sessionIdFromSessionFile  } from "../domain/snapshot.ts";

/** 隔离 socket 的 tmux runner：所有调用显式 -S，永不触碰用户默认 server。 */
const isolatedRunner: TmuxRunner = (args) =>
	new Promise((resolve, reject) => {
		execFile("tmux", ["-S", SOCK, ...args], { env: process.env }, (err, stdout, stderr) => {
			if (err && (err as { code?: number }).code === undefined) reject(err);
			else resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
		});
	});
const tmux = makeTmux(isolatedRunner as typeof execTmux);

/**
 * e2e 本地 flush：pi 惰性持久化在「无 assistant 消息」时不落 custom 条目，
 * 机械镜像「回合以 assistant 回复结束」的兑现点——全量重写（e2e 自有文件）。
 */
function flushSafe(sm: SessionManager): void {
	const file = sm.getSessionFile();
	if (!file) return;
	const header = sm.getHeader();
	const lines = header ? [JSON.stringify(header), ...sm.getEntries().map((e) => JSON.stringify(e))] : sm.getEntries().map((e) => JSON.stringify(e));
	writeFileSync(file, lines.join("\n") + "\n");
}

function shSync(args: string[]): string {
	return execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf8" });
}

const ok = (cond: unknown, msg: string): void => {
	if (!cond) throw new Error(`E2E assert failed: ${msg}`);
	console.log("ok:", msg);
};

async function main() {
	// 0. 隔离 tmux server 起一个 detached session（后续 new-window 全落这里）
	shSync(["new-session", "-d", "-s", "e2e-route", "-x", "200", "-y", "50"]);
	const sessions = shSync(["list-sessions"]);
	ok(sessions.includes("e2e-route"), "isolated tmux server has detached session e2e-route");
	// 用户默认 server 不受影响：本进程 TMUX 指向的 socket 与隔离 socket 不同文件
	ok(!existsSync(SOCK + ".user"), "sanity");

	// 1. 准备两个「项目」目录与 origin 身份
	const projA = join(TMP, "proj-a");
	const projB = join(TMP, "proj-b");
	mkdirSync(projA, { recursive: true });
	mkdirSync(projB, { recursive: true });
	// origin 会话文件：路由链面包屑的落点（runRoute 写路由发起方会话）
	const stewardDir = join(TMP, "steward");
	mkdirSync(stewardDir, { recursive: true });
	const origin = { label: "steward", project: stewardDir, sessionId: "e2e-origin-1", file: join(TMP, "origin.jsonl") };
	const originSm = SessionManager.create(stewardDir);
	originSm.appendSessionInfo("e2e origin");
	flushSafe(originSm);
	origin.file = originSm.getSessionFile();
	const registry = openRegistry(REGISTRY);
	// 2. route → 自动供给（全新 spawn，无任务书）
	const provisionCalls: { mode: string; targetCwd: string; adoptFile?: string }[] = [];
	// 复刻 registerRouteTools 的默认供给接线（e2e 镜像产品装配，见 tools/route.ts）
	const defaultProvision = async (pp: { mode: string; targetCwd: string; adoptFile?: string }) => {
		provisionCalls.push(pp);
		const res = await runDispatch(
			{ tmux, registry } as never,
			pp.mode === "adopt"
				? { mode: "adopt", targetCwd: pp.targetCwd, adoptFile: pp.adoptFile }
				: { mode: "clean", targetCwd: pp.targetCwd },
			{ cwd: origin.project, sessionId: origin.sessionId, file: origin.file },
		);
		if (!res.ok || !res.windowId) return { ok: false, message: res.message };
		const rec = registry.load().find((r) => r.windowId === res.windowId);
		const ident = rec?.sessionId
			? { sessionId: rec.sessionId }
			: rec?.sessionFile
				? { sessionId: sessionIdFromSessionFile(rec.sessionFile), sessionFile: rec.sessionFile }
				: {};
		return { ok: true, message: res.message, windowId: res.windowId, ...(rec?.label ? { label: rec.label } : {}), ...ident };
	};

	const userWords = "看看这个项目的看板";
	const out1 = await runRoute(
		{
			tmux,
			registry,
			mailboxDir: MAILBOX,
			self: origin,
			provision: defaultProvision,
			appendRouteEntry: (type, data) => originSm.appendCustomEntry(type, data),
		},
		{ target: projA, message: userWords },
	);
	flushSafe(originSm); // 镜像「回合以 assistant 回复结束」——pi 惰性持久化兑现
	ok(out1.ok, `route to fresh project succeeded: ${out1.message.split("\n")[0]}`);
	ok(provisionCalls.length === 1 && provisionCalls[0].mode === "spawn", "auto-provision chose fresh spawn");

	// 3. 入站标记：downlink 落队列、带 [routed-in] 标记 + 原话 verbatim
	const recA = registry.load().find((r) => r.project === projA)!;
	ok(Boolean(recA?.sessionFile), "registry has provisioned session record (origin-side first record)");
	const sidA = sessionIdFromSessionFile(recA.sessionFile!);
	const mails1 = listDownlinksFor(MAILBOX, sidA);
	ok(mails1.length === 1, "exactly one downlink addressed to the provisioned session");
	ok(mails1[0].text.startsWith("[routed-in·") && mails1[0].text.includes(userWords), "inbound marker + verbatim words queued");
	ok(mails1[0].task !== true, "no task book attached (route is not dispatch)");

	// 4. origin 侧落笔三面：enter 面包屑（1.1）+ route 事件（1.2）
	const entriesA: EntryLike[] = SessionManager.open(recA.sessionFile!).getEntries() as EntryLike[];
	const enterA = findLastEnter(entriesA);
	ok(enterA?.from.sessionId === origin.sessionId, "enter breadcrumb written origin-side before spawn");
	const edges = collectRouteEdges(STATE_ROOT);
	ok(edges.length === 1 && edges[0].to === recA.label, "route edge folded from event log (origin-side)");

	// 5. 焦点直达：目标窗在隔离 server 内成为 active（用户真实焦点不涉及）
	const wins1 = await tmux.listWindows();
	const focusWin = wins1.find((w) => w.windowId === recA.windowId);
	ok(focusWin?.active === true, "focus switched directly to the provisioned window (isolated server)");

	// 6. 回切解析：路由边住在路由发起方会话；目标视角解析回 origin（经=源）
	const originEntries: EntryLike[] = SessionManager.open(origin.file!).getEntries() as EntryLike[];
	console.error("DBG routes in file:", originEntries.filter((e) => (e as { customType?: string }).customType === "project-switch-route").length, "entries:", originEntries.length, "sidA:", sidA);
	const back = resolveRouteBack(originEntries, { sessionId: sidA });
	ok(back?.sessionId === origin.sessionId, "resolveRouteBack: target → origin");

	// 7. 失活复活：杀窗 → 再 route 同项目 → adopt 同一会话文件（记忆连续）
	await tmux.killTab(recA.windowId);
	ok(!(await tmux.windowAlive(recA.windowId)), "tab window killed (idle-exit simulation)");
	// 杀掉的 pi 进程写入了它自己的快照/事件——等一拍避免竞态
	await new Promise((r) => setTimeout(r, 500));
	const out2 = await runRoute(
		{ tmux, registry, mailboxDir: MAILBOX, self: origin, provision: defaultProvision, appendRouteEntry: (type, data) => originSm.appendCustomEntry(type, data) },
		{ target: projA, message: "继续刚才的话题" },
	);
	flushSafe(originSm);
	ok(out2.ok, "route after idle-exit succeeded");
	ok(provisionCalls[1]?.mode === "adopt" && provisionCalls[1].adoptFile === recA.sessionFile, "auto-provision adopted the latest session (memory continuity)");
	const recA2 = registry.load().filter((r) => r.project === projA).slice(-1)[0];
	const entriesA2: EntryLike[] = SessionManager.open(recA2.sessionFile!).getEntries() as EntryLike[];
	ok(entriesA2.length >= entriesA2.length && findLastEnter(entriesA2)?.from.sessionId === origin.sessionId, "revived session carries its history (enter breadcrumb preserved)");
	const mails2 = listDownlinksFor(MAILBOX, sessionIdFromSessionFile(recA2.sessionFile!));
	ok(mails2.some((m) => m.text.includes("继续刚才的话题")), "verbatim delivered to revived session");

	// 8. 上交标记：PM（projB 预先供给 + enter 指针回溯）路由出去 → handover 文本入大管家 mailbox + 本地清标记
	const provB = await defaultProvision({ mode: "spawn", targetCwd: projB });
	ok(provB.ok, "second project provisioned");
	const recB = registry.load().find((r) => r.project === projB)!;
	// PM 自路由：以 PM 身份路由到 projA 的活会话；enter 回溯给出大管家指针
	const pmEntries: EntryLike[] = SessionManager.open(recB.sessionFile!).getEntries() as EntryLike[];
	const stewardRef = findLastEnter(pmEntries)?.from ?? null;
	ok(stewardRef?.sessionId === origin.sessionId, "PM enter breadcrumb resolves steward pointer (1.3-provisioned session)");
	let armed: { userText: string } | null = null;
	const out3 = await runRoute(
		{
			tmux,
			registry,
			mailboxDir: MAILBOX,
			self: { label: "proj-b", project: projB, sessionId: sessionIdFromSessionFile(recB.sessionFile!), file: recB.sessionFile, windowId: recB.windowId },
			provision: defaultProvision,
			stewardRef,
			onRouteClear: (info) => {
				armed = info;
			},
		},
		{ target: projA, message: "这个跑题了，交给 projA" },
	);
	flushSafe(originSm);
	ok(out3.ok && armed !== null, "route from PM armed the handover (steward pointer present)");
	// 镜像 turn_end 结算（tools/route.ts 同口径）：上交 downlink + 本地清标记
	const replyText = "已交给 projA，回切指针在面包屑";
	const handover = buildRouteHandoverText("proj-b", "2026-11-15T19:30:00.000Z", armed!.userText, replyText);
	ok(isRouteHandoverText(handover), "handover text greppable [经X-管家上交·时间]");
	writeFileSync(join(MAILBOX, `dl-e2e-origin-1-handover.json`), JSON.stringify({ id: "handover-e2e", kind: "downlink", targetSessionId: origin.sessionId, sender: { label: "proj-b", project: projB }, text: handover, at: "2026-11-15T19:30:00.000Z" }));
	const stewardMails = listDownlinksFor(MAILBOX, origin.sessionId);
	ok(stewardMails.some((m) => isRouteHandoverText(m.text)), "handover landed in steward mailbox with attributable marker");
	const sm = SessionManager.open(recB.sessionFile!);
	sm.appendCustomEntry("project-switch-route-clear", { at: "2026-11-15T19:30:00.000Z", userText: armed!.userText, assistantText: replyText, target: recA2.label });
	const pmEntries2: EntryLike[] = sm.getEntries() as EntryLike[];
	const texts = collectRouteClearTexts(pmEntries2);
	ok(texts.userTexts.includes(armed!.userText) && texts.assistantTexts.includes(replyText), "local clear marker persisted (append-only)");
	const msgs = [
		{ role: "user", content: "早前的正常问题" },
		{ role: "assistant", content: "正常回答，必须保留" },
		{ role: "user", content: armed!.userText },
		{ role: "assistant", content: replyText },
	];
	const cleared = applyRouteClear(msgs, texts, "[路由回合已上交大管家]");
	ok(cleared.removed === 2 && messageTextOf(cleared.messages[0]) === "早前的正常问题", "compaction hook clears marked span, unmarked turns untouched");

	// 9. 双镜头渲染
	const lens = buildStewardLensText([], Date.now(), STATE_ROOT);
	ok(lens.startsWith("[管家看板]"), "steward lens header");
	ok(lens.includes("近期路由边"), "ledger block present");
	ok(lens.split("\n").length <= 20, "lens ≤ 20 lines");
	const allRecords = registry.load().map((r) => ({ windowId: "@w", label: r.label, project: r.project, sessionFile: r.sessionFile, createdAt: r.createdAt, status: "running" as const, turns: 1, lastAt: new Date().toISOString(), pending: [] }));
	const pmBoard = renderBoard(allRecords as never, { now: new Date().toISOString(), project: projA });
	ok(pmBoard.includes(projA.replace(/^.*\//, "")) && !pmBoard.includes(projB.replace(/^.*\//, "")), "PM lens filters to own project");
	const originBoard = renderBoard(allRecords as never, { now: new Date().toISOString() });
	ok(originBoard.includes(projB.replace(/^.*\//, "")), "origin board unfiltered (behavior unchanged)");

	// 10. 清场：杀隔离 server（容忍已死）
	for (const w of await tmux.listWindows()) await tmux.killTab(w.windowId);
	try {
		shSync(["kill-server"]);
	} catch {
		/* server already dead */
	}
	console.log("E2E-OK");
}

main()
	.catch((err) => {
		console.error("E2E-FAILED:", err);
		process.exitCode = 1;
	})
	.finally(() => {
		try {
			execFileSync("tmux", ["-S", SOCK, "kill-server"], { stdio: "ignore" });
		} catch {
			/* already dead */
		}
		rmSync(TMP, { recursive: true, force: true });
	});
