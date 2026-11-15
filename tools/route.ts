/**
 * tools/route.ts — P1 1.2：`route` 原子命令（DESIGN-STEWARDS §3/§4/§13）。
 *
 * 路由 = 识别项目 + 焦点直达 + 传用户原话（verbatim）。与 tab_spawn（派遣）
 * 平行而非从属：派遣不切窗、发任务书；路由切窗、带用户进对话。
 *
 * 本命令只做机械移交，零 LLM 判断（判断「这是不是路由」属章程软层）：
 *  1. 机械解析目标：registry 里项目路径精确 → label 精确 → label 前缀；
 *     活窗过滤；项目无活会话 → 自动供给（1.3：全新 spawn / 失活 adopt 复活，不带任务书）。
 *  2. 入站标记：`[routed-in·<ISO>·<来源>]` 机械拼装，前置于用户原话下行。
 *  3. 路由链：route 面包屑记 源/经/达（写入本会话），"回刚才那个"可逆向解析。
 *  4. 边落账：route 事件（大管家侧机械记录，判断分布、记录集中）+ downlink
 *     事件双写（writeDownlink 自带）。
 *  5. 焦点直达：单次 select-window 到目标窗口，不经过任何第三方窗口。
 *
 * 不变式：用户原话 verbatim——本命令不改写、不增删、不翻译 message 内容。
 */
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { statSync } from "node:fs";
import { sessionIdFromSessionFile } from "../domain/snapshot.ts";
import { listSessions } from "../infra/discovery.ts";
import { runDispatch } from "./spawn.ts";
import { writeDownlink } from "../delivery/downlink.ts";
import { emitEvent } from "../core/events.ts";
import { projectName } from "../dispatch/dispatch.ts";
import { textResult } from "../core/ui-util.ts";
import {
	BREADCRUMB_ROUTE,
	BREADCRUMB_ROUTE_CLEAR,
	buildRouteHandoverText,
	buildRouteInMarker,
	collectRouteClearTexts,
	applyRouteClear,
	findLastEnter,
	writeRoute,
	type BreadcrumbRef,
	type EntryLike,
	type RouteClearMarker,
	type RouteMarker,
} from "../core/breadcrumbs.ts";
import { messageText as messageTextOf } from "../core/breadcrumbs.ts";
import { MAILBOX_DIR } from "../delivery/mailbox.ts";
import { debugLog } from "../core/debug.ts";
/** 结构化压缩事件（unified-compaction.ts 同款本地声明：本仓 node_modules 旧类型不导出）。 */
type CompactEvent = {
	preparation: {
		messagesToSummarize: unknown[];
		firstKeptEntryId: string;
		tokensBefore: number;
		previousSummary?: string;
		settings: { reserveTokens: number };
	};
	branchEntries: unknown[];
	signal?: AbortSignal;
};
import { notifyQuiet } from "../core/ui-util.ts";
import type { ExtensionState, RegistryApi, TmuxApi } from "../context.ts";
import type { TabRecord } from "../domain/ownership.ts";

/** 单侧会话指针（面包屑 源/经/达 共用形状）。 */
export interface RouteEndpoint {
	label: string;
	project: string;
	sessionId?: string;
	file?: string;
	windowId?: string;
}

/** 自动供给计划（P1 1.3，DESIGN-STEWARDS §9）：spawn = 全新项目管家；adopt = 复活失活会话。 */
export interface ProvisionPlan {
	mode: "spawn" | "adopt";
	targetCwd: string;
	/** adopt 的目标会话文件（记忆连续硬要求：复活带自身历史）。 */
	adoptFile?: string;
}

export interface ProvisionOutcome {
	ok: boolean;
	message: string;
	windowId?: string;
	label?: string;
	sessionId?: string;
	sessionFile?: string;
}

export interface RouteDeps {
	tmux: Pick<TmuxApi, "listWindows" | "focusTab">;
	registry: Pick<RegistryApi, "load">;
	mailboxDir: string;
	/** 路由发起方（当前会话）身份。 */
	self: RouteEndpoint;
	/** 路由链面包屑落笔（默认 ctx.sessionManager.appendCustomEntry；测试注入）。 */
	appendRouteEntry?: (type: string, data?: unknown) => unknown;
	now?: () => Date;
	/** 自动供给（P1 1.3）：无活会话 → spawn/adopt。默认接线 runDispatch（tools/spawn.ts，
	 *  复用 tab_spawn 既有机制不改语义）；测试注入 fake。 */
	provision?: (plan: ProvisionPlan) => Promise<ProvisionOutcome>;
	/** 目录存在性判定（默认 existsSync+isDirectory；测试注入）。 */
	existsDir?: (p: string) => boolean;
	/** 项目会话列举（默认 listSessions，按 modified 降序；测试注入）。 */
	listSessionsFn?: (project: string) => Promise<{ file: string; modified: string }[]>;
	/** P1 1.4：路由发起方会话的 enter 面包屑回溯结果（大管家指针）。缺 = 无上交
	 *  （steward 自路由本地留，§7 大管家侧不交）。由调用方机械解析后注入。 */
	stewardRef?: BreadcrumbRef | null;
	/** P1 1.4：路由成功且有大管家指针时置位（turn_end 结算上交+本地清标记）。 */
	onRouteClear?: (info: { at: string; userText: string; targetLabel: string; steward: BreadcrumbRef }) => void;
}

export interface RoutePlan {
	/** 绝对项目目录路径，或目标 tab 的 label（精确/唯一前缀）。 */
	target: string;
	/** 用户原话 verbatim——本工具不改写。 */
	message: string;
}

const stripSlashes = (p: string): string => p.replace(/[\\/]+$/, "");

/**
 * 机械解析路由目标（纯函数，可单测）。匹配序：项目路径精确 → label 精确 →
 * label 唯一前缀；只认活窗记录。0/多命中与死窗都是显式错误（不猜）。
 */
export function resolveRouteTarget(
	records: TabRecord[],
	target: string,
	aliveWindowIds: ReadonlySet<string>,
): { ok: true; record: TabRecord } | { ok: false; error: string } {
	const t = stripSlashes(target);
	const alive = records.filter((r) => aliveWindowIds.has(r.windowId));
	const known = [...new Set(records.map((r) => r.project))];

	const byProject = alive.filter((r) => stripSlashes(r.project) === t);
	if (byProject.length === 1) return { ok: true, record: byProject[0] };
	if (byProject.length > 1) {
		return {
			ok: false,
			error: `ambiguous target: ${byProject.length} live tabs hold project ${t} — pass the tab label instead (${byProject.map((r) => r.label).join(", ")})`,
		};
	}
	if (byProject.length === 0 && records.some((r) => stripSlashes(r.project) === t)) {
		return { ok: false, error: `no live session for ${t} (its tab is gone or idle-exited)` };
	}

	const byLabelExact = alive.filter((r) => r.label === t);
	if (byLabelExact.length === 1) return { ok: true, record: byLabelExact[0] };
	if (byLabelExact.length > 1) {
		return { ok: false, error: `ambiguous label ${t}: ${byLabelExact.map((r) => r.windowId).join(", ")}` };
	}
	const byPrefix = alive.filter((r) => r.label.startsWith(t) && t.length > 0);
	if (byPrefix.length === 1) return { ok: true, record: byPrefix[0] };
	if (byPrefix.length > 1) {
		return { ok: false, error: `ambiguous label prefix ${t}: matches ${byPrefix.map((r) => r.label).join(", ")}` };
	}

	return {
		ok: false,
		error: `no live session matches ${target}; known projects: ${known.length > 0 ? known.join(", ") : "(none)"}.`,
	};
}

/** 单文件 mtime（stat 失败 → epoch，排序退居末位不炸）。 */
function mtimeOf(file: string): number {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return 0;
	}
}

/**
 * 自动供给判定（P1 1.3，机械，DESIGN-STEWARDS §9）：
 * - 目标是路径 → 该项目；目标是 label → 仅当唯一死记录匹配（失活会话复活）。
 * - 目录不存在/非目录 → 显式报错（不留下半个会话）。
 * - 有任何历史会话文件（registry 死记录 ∪ 项目下列出的 sessions）→ adopt 最新
 *   （记忆连续硬要求）；一个都没有 → 全新 spawn（不带任务书，行为由项目自身
 *   AGENTS.md 接管；不引入章程模板——那是 P2）。
 */
export async function planAutoProvision(
	deps: Pick<RouteDeps, "existsDir" | "listSessionsFn">,
	records: TabRecord[],
	target: string,
	aliveWindowIds: ReadonlySet<string>,
): Promise<{ ok: true; plan: ProvisionPlan } | { ok: false; error: string }> {
	const isPath = target.startsWith("/");
	let project: string;
	let deadFile: string | undefined;
	if (isPath) {
		project = stripSlashes(target);
	} else {
		// label 只能复活已知失活会话：唯一死记录精确/前缀匹配；否则不猜
		const dead = records.filter((r) => !aliveWindowIds.has(r.windowId));
		const exact = dead.filter((r) => r.label === target);
		const prefix = dead.filter((r) => r.label.startsWith(target) && target.length > 0);
		const hit = exact.length === 1 ? exact : prefix.length === 1 ? prefix : [];
		if (hit.length !== 1) {
			return { ok: false, error: `cannot auto-provision by label "${target}": no unique dead record matches` };
		}
		project = hit[0].project;
		deadFile = hit[0].sessionFile;
	}
	const dirOk = deps.existsDir ?? ((p: string) => {
		try {
			return statSync(p).isDirectory();
		} catch {
			return false;
		}
	});
	if (!dirOk(project)) {
		return { ok: false, error: `cannot auto-provision: ${project} does not exist or is not a directory` };
	}
	// 复活候选：registry 死记录的会话文件 ∪ 项目下列出的历史会话，取 mtime 最新
	const listFn = deps.listSessionsFn ?? listSessions;
	const candidates = new Map<string, number>();
	if (deadFile) candidates.set(deadFile, mtimeOf(deadFile));
	try {
		for (const s of await listFn(project)) {
			if (!candidates.has(s.file)) candidates.set(s.file, Date.parse(s.modified) || mtimeOf(s.file));
		}
	} catch {
		/* 列举失败：退回死记录候选（保守，仍可复活） */
	}
	let best: string | undefined;
	let bestM = -1;
	for (const [file, m] of candidates) {
		if (m > bestM) {
			best = file;
			bestM = m;
		}
	}
	return best
		? { ok: true, plan: { mode: "adopt", targetCwd: project, adoptFile: best } }
		: { ok: true, plan: { mode: "spawn", targetCwd: project } };
}

function endpointOf(r: TabRecord): RouteEndpoint {
	return {
		label: r.label,
		project: r.project,
		...(r.sessionId ? { sessionId: r.sessionId } : {}),
		...(r.sessionFile ? { file: r.sessionFile } : {}),
		windowId: r.windowId,
	};
}

export async function runRoute(
	deps: RouteDeps,
	plan: RoutePlan,
): Promise<{ ok: boolean; message: string; marker?: RouteMarker }> {
	if (!plan.message || !plan.message.trim()) {
		return { ok: false, message: "Error: route requires the user's verbatim words (message); routing an empty message is a dispatch, not a route." };
	}

	// 目标解析（机械，不猜）：存活集来自单次 list-windows（不信 registry 滞后态）
	const records = deps.registry.load();
	const windows = await deps.tmux.listWindows();
	const aliveWindowIds = new Set(windows.filter((w) => !w.dead).map((w) => w.windowId));
	const resolved = resolveRouteTarget(records, plan.target, aliveWindowIds);
	let target: RouteEndpoint;
	let provisioned: ProvisionPlan["mode"] | undefined;
	if (resolved.ok) {
		const record = resolved.record;
		if (deps.self.windowId && record.windowId === deps.self.windowId) {
			return { ok: false, message: "Error: target is the current window — the user is already talking to this session." };
		}
		target = endpointOf(record);
	} else {
		// P1 1.3 自动供给：项目无活会话 → 机械 spawn/adopt（§9 生命周期），路由不因
		// 「那边还没人」而失败；失败如实报告不静默。
		const provisioned1 = await planAutoProvision(deps, records, plan.target, aliveWindowIds);
		if (!provisioned1.ok) return { ok: false, message: `Error: ${resolved.error} ${provisioned1.error}` };
		const provision = deps.provision;
		if (!provision) return { ok: false, message: "Error: auto-provision unavailable in this context." };
		const prov = await provision(provisioned1.plan);
		if (!prov.ok || !prov.windowId) {
			return { ok: false, message: `Error: auto-provision failed (${provisioned1.plan.mode} ${provisioned1.plan.targetCwd}) — ${prov.message}` };
		}
		provisioned = provisioned1.plan.mode;
		target = {
			label: prov.label ?? projectName(provisioned1.plan.targetCwd),
			project: provisioned1.plan.targetCwd,
			...(prov.sessionId ? { sessionId: prov.sessionId } : {}),
			...(prov.sessionFile ? { file: prov.sessionFile } : {}),
			windowId: prov.windowId,
		};
	}

	const targetSessionId = target.sessionId ?? sessionIdFromSessionFile(target.file ?? "");
	if (!targetSessionId) {
		return { ok: false, message: `Error: cannot address target session (${target.label}): no session id on record.` };
	}

	const at = (deps.now ?? (() => new Date()))().toISOString();
	const sourceLabel = deps.self.label || projectName(deps.self.project);
	const inMarker = buildRouteInMarker(sourceLabel, at);

	// 入站下行：标记行 + 用户原话 verbatim（原话只下行，路由者评论不下传）
	const mail = writeDownlink(deps.mailboxDir, {
		targetSessionId,
		at,
		sender: {
			label: sourceLabel,
			project: deps.self.project,
			...(deps.self.sessionId ? { sessionId: deps.self.sessionId } : {}),
		},
		text: `${inMarker}\n${plan.message}`,
	});

	// 路由链面包屑（源/经/达）写入路由发起方会话——机械首录（1.1 同思路：落笔不依赖对方）
	const source: BreadcrumbRef = {
		cwd: deps.self.project,
		...(deps.self.sessionId ? { sessionId: deps.self.sessionId } : {}),
		...(deps.self.file ? { file: deps.self.file } : {}),
	};
	const via = source; // 本原语只有单边：经 = 发起方（链式转发时由转发方再 route，逐边留痕）
	const marker: RouteMarker = {
		source,
		via,
		target: { cwd: target.project, ...(targetSessionId ? { sessionId: targetSessionId } : {}), ...(target.file ? { file: target.file } : {}) },
		at,
	};
	if (deps.appendRouteEntry) {
		deps.appendRouteEntry(BREADCRUMB_ROUTE, marker);
	}

	// P1 1.4：PM 侧跑题回合——置位待上交（turn_end 结算：整回合内容上交大管家
	// + 本地立即清标记；steward 自路由无 enter 指针 → 本地留，§7 大管家侧不交）。
	if (deps.stewardRef && deps.onRouteClear) {
		deps.onRouteClear({
			at,
			userText: plan.message,
			targetLabel: target.label,
			steward: deps.stewardRef,
		});
	}

	// 边落账：route 事件（机械记录，零 LLM）——判断分布、记录集中。
	// at 由 appendEvent 内部填（id 自带毫秒时戳），此处不传。
	emitEvent({
		type: "route",
		tab: target.label,
		sessionId: targetSessionId,
		project: deps.self.project,
		by: "agent",
		routeFrom: { label: sourceLabel, cwd: deps.self.project, ...(deps.self.sessionId ? { sessionId: deps.self.sessionId } : {}) },
		routeVia: { label: sourceLabel, cwd: deps.self.project },
		routeTo: { label: target.label, cwd: target.project, sessionId: targetSessionId },
		downlinkId: mail.id,
	}, { text: plan.message });

	// 焦点直达：单次 select-window，不经过任何第三方窗口
	const focused = await deps.tmux.focusTab(target.windowId!);

	const lines = [
		`Routed to ${target.label} (${target.project})${provisioned ? ` — session auto-provisioned (${provisioned === "adopt" ? "adopted latest session, memory preserved" : "fresh spawn, no task book"})` : ""}.`,
		`User's words delivered verbatim with inbound marker ${inMarker} (downlink ${mail.id}).`,
		`Route chain recorded: 源 ${sourceLabel} / 经 ${sourceLabel} / 达 ${target.label}${targetSessionId ? ` (${targetSessionId})` : ""} — "back to the previous one" resolves mechanically from breadcrumbs.`,
		focused
			? "Focus switched directly to the target window (single hop)."
			: `Focus switch FAILED (select-window ${target.windowId}); the message is queued — focus manually (/tabs).`,
		"Your reply stays in this session (steward) — do not send commentary to the target; the user's original words travel down only.",
	];
	return { ok: true, message: lines.join("\n"), marker };
}

const ROUTE_DESCRIPTION = `Hand the user's verbatim words to another project's live session and switch the user's focus directly to its window.

Use when the conversation should CONTINUE with the target session (routing), not when a task can run unattended (use tab_spawn for dispatch). Zero judgment here: deciding WHETHER to route is yours (charter); this tool only mechanically transfers.

Mechanics:
- message must be the user's words VERBATIM — never rewritten, never annotated; your commentary stays in your own session.
- The target receives "[routed-in·<time>·<your-label>]" + the verbatim text.
- A route breadcrumb (源/经/达) is written to your session; "go back to the previous one" resolves mechanically from it.
- The route edge is recorded mechanically in the event log (steward-side ledger).
- Ambiguity and self-routing errors are explicit; auto-provisioning failures are reported honestly (no half-created session is hidden).`;

/**
 * P1 1.4 大管家定位选型（设计 §7 未定义处，本单拍板为机械选型）：
 * 路由链回溯——发起方会话文件里的 enter 面包屑 `from` 即大管家指针（1.1 起
 * origin 侧首录，1.3 自动供给的会话也必带：供给本身就是一次 dispatch）。
 * 无 enter（steward 自身 / 手工 reopen 的会话）→ null = 不上交（大管家侧本
 * 就留自己路由回合，§7 两级策略自洽）。
 */
export function resolveStewardRef(entries: EntryLike[]): BreadcrumbRef | null {
	const enter = findLastEnter(entries);
	if (!enter?.from) return null;
	return enter.from;
}

export function registerRouteTools(pi: ExtensionAPI, s: ExtensionState): void {
	// P1 1.4 turn_end 结算：本回合若路由过（PM 身份），机械上交大管家 + 本地
	// 立即清标记。上交失败如实通知，不影响路由本身（边已落、话已传——上交是
	// 记忆补充不是链路依赖）。
	(pi.on as unknown as (
		event: "turn_end",
		handler: (e: unknown, ctx: ExtensionContext) => Promise<undefined> | undefined,
	) => void)("turn_end", (_event, ctx) => {
		const pending = s.routeClearPending;
		if (!pending) return undefined;
		s.routeClearPending = null;
		try {
			// 本地回复要点：本回合刚结束，最后一条 assistant 消息即本回合回复
			const entries = ctx.sessionManager.getEntries() as EntryLike[];
			let replyText = "";
			for (let i = entries.length - 1; i >= 0; i--) {
				const e = entries[i] as { type?: string; message?: { role?: string; content?: unknown } };
				if (e?.type === "message" && e.message?.role === "assistant") {
					replyText = messageTextOf(e.message);
					break;
				}
			}
			// 本地立即清标记（append-only，不删条目；面包屑行本就是 custom 条目保留）
			const clearMarker: RouteClearMarker = {
				at: pending.at,
				userText: pending.userText,
				...(replyText ? { assistantText: replyText } : {}),
				target: pending.targetLabel,
			};
			pi.appendEntry(BREADCRUMB_ROUTE_CLEAR, clearMarker);
			// 上交大管家：downlink 进大管家邮箱（复用既有通道；寻址 = enter 回溯的
			// 大管家 sessionId；大管家 mailbox = 进程级默认——它是 origin，不经派遣 env）
			const text = buildRouteHandoverText(
				projectName(ctx.cwd),
				pending.at,
				pending.userText,
				replyText || "（本地回复要点缺失）",
			);
			writeDownlink(MAILBOX_DIR, {
				targetSessionId: pending.steward.sessionId ?? "",
				at: pending.at,
				sender: { label: pending.targetLabel, project: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() },
				text,
			});
			notifyQuiet(ctx, "路由回合已上交大管家并标记本地立即清。");
		} catch (e) {
			// 上交失败：如实报告，路由已成功不回滚
			notifyQuiet(ctx, `路由回合上交失败（路由本身不受影响，内容只留本地）：${e instanceof Error ? e.message : String(e)}`, "error");
		}
		return undefined;
	});

	// P1 1.4 压缩钩子：扫已标记 span，命中消息替换为面包屑占位后返回 undefined
	//（不拦截压缩——默认摘要器读同一 preparation 对象）。无标记时零接触（红线：
	// 只作用于已标记 span）。注册顺序在 board（unified 拦截）之前，保证 unified
	// 骨架读到的是已清版本。
	(pi.on as unknown as (
		event: "session_before_compact",
		handler: (e: CompactEvent, ctx: ExtensionContext) => Promise<undefined>,
	) => void)("session_before_compact", async (event, ctx) => {
		try {
			const entries = ctx.sessionManager.getEntries() as EntryLike[];
			const texts = collectRouteClearTexts(entries);
			if (texts.userTexts.length === 0 && texts.assistantTexts.length === 0) return;
			const msgs = event.preparation.messagesToSummarize as unknown[];
			const cleared = applyRouteClear(
				msgs,
				texts,
				"[路由回合已上交大管家] 本回合对话内容已机械移交大管家会话历史，本地仅保留面包屑（回切指针可用）。",
			);
			if (cleared.removed > 0) {
				msgs.splice(0, msgs.length, ...cleared.messages);
				debugLog("[pi-project-switcher]", `立即清：压缩摘要剔除 ${cleared.removed} 条已上交回合消息`);
			}
		} catch (e) {
			debugLog("[pi-project-switcher]", `立即清钩子失败（压缩照常）：${e instanceof Error ? e.message : String(e)}`);
		}
		return undefined;
	});

	const params = Type.Object({
		target: Type.String({
			description:
				"Absolute path of the target project directory, or the tab label (exact, or a unique prefix). A LIVE session routes directly; a project with no live session is auto-provisioned (fresh spawn, or adopt of its latest session to preserve memory — no task book attached; behavior is governed by the project's own AGENTS.md).",
		}),
		message: Type.String({
			description:
				"The user's words VERBATIM — the exact text to hand over. Do not paraphrase, summarize, or append your own commentary; commentary stays in your session.",
		}),
	});

	const tool: ToolDefinition<typeof params> = {
		name: "route",
		label: "Route conversation",
		description: ROUTE_DESCRIPTION,
		parameters: params,
		async execute(_id, p, _signal, _onUpdate, ctx) {
			const outcome = await runRoute(
				{
					tmux: s.tmux,
					registry: s.registry,
					mailboxDir: s.mailboxDir,
					self: {
						label: projectName(ctx.cwd),
						project: ctx.cwd,
						sessionId: ctx.sessionManager.getSessionId(),
						file: ctx.sessionManager.getSessionFile(),
						windowId: s.myTmuxWindowId,
					},
					appendRouteEntry: (type, data) => pi.appendEntry(type, data),
					// P1 1.4：enter 面包屑回溯大管家指针（无 enter = steward 自路由，不上交）
					stewardRef: resolveStewardRef(ctx.sessionManager.getEntries() as EntryLike[]),
					onRouteClear: (info) => {
						s.routeClearPending = info;
					},
					// P1 1.3 默认供给：复用 runDispatch（tab_spawn 机制，不改语义）。
					// clean 无 briefing / adopt 无 kickoff → buildDispatchMessage 为空 →
					// 无任务书、无 kickoff watcher——窗口开了就等人说话，行为由项目
					// 自身 AGENTS.md 接管（三层架构前提）。供给后从 registry 取
					// label/sessionFile（origin 侧已落笔，1.1 同思路不依赖 tab 侧）。
					provision: async (pp) => {
						const res = await runDispatch(
							s,
							pp.mode === "adopt"
								? { mode: "adopt", targetCwd: pp.targetCwd, adoptFile: pp.adoptFile }
								: { mode: "clean", targetCwd: pp.targetCwd },
							{
								cwd: ctx.cwd,
								sessionId: ctx.sessionManager.getSessionId(),
								file: ctx.sessionManager.getSessionFile(),
							},
						);
						if (!res.ok || !res.windowId) return { ok: false, message: res.message };
						const rec = s.registry.load().find((r) => r.windowId === res.windowId);
						const ident = rec?.sessionId
							? { sessionId: rec.sessionId }
							: rec?.sessionFile
								? { sessionId: sessionIdFromSessionFile(rec.sessionFile), sessionFile: rec.sessionFile }
								: {};
						return {
							ok: true,
							message: res.message,
							windowId: res.windowId,
							...(rec?.label ? { label: rec.label } : {}),
							...ident,
						};
					},
				},
				p as RoutePlan,
			);
			return textResult(outcome.message);
		},
	};
	pi.registerTool(tool);
}
