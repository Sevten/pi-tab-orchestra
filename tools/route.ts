/**
 * tools/route.ts — P1 1.2：`route` 原子命令（DESIGN-STEWARDS §3/§4/§13）。
 *
 * 路由 = 识别项目 + 焦点直达 + 传用户原话（verbatim）。与 tab_spawn（派遣）
 * 平行而非从属：派遣不切窗、发任务书；路由切窗、带用户进对话。
 *
 * 本命令只做机械移交，零 LLM 判断（判断「这是不是路由」属章程软层）：
 *  1. 机械解析目标：registry 里项目路径精确 → label 精确 → label 前缀；
 *     活窗过滤；0 命中/多命中/死窗均机械报错（自动 spawn/adopt 属 1.3）。
 *  2. 入站标记：`[routed-in·<ISO>·<来源>]` 机械拼装，前置于用户原话下行。
 *  3. 路由链：route 面包屑记 源/经/达（写入本会话），"回刚才那个"可逆向解析。
 *  4. 边落账：route 事件（大管家侧机械记录，判断分布、记录集中）+ downlink
 *     事件双写（writeDownlink 自带）。
 *  5. 焦点直达：单次 select-window 到目标窗口，不经过任何第三方窗口。
 *
 * 不变式：用户原话 verbatim——本命令不改写、不增删、不翻译 message 内容。
 */
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sessionIdFromSessionFile } from "../domain/snapshot.ts";
import { writeDownlink } from "../delivery/downlink.ts";
import { emitEvent } from "../core/events.ts";
import { projectName } from "../dispatch/dispatch.ts";
import { textResult } from "../core/ui-util.ts";
import {
	BREADCRUMB_ROUTE,
	buildRouteInMarker,
	writeRoute,
	type BreadcrumbRef,
	type RouteMarker,
} from "../core/breadcrumbs.ts";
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

export interface RouteDeps {
	tmux: Pick<TmuxApi, "listWindows" | "focusTab">;
	registry: Pick<RegistryApi, "load">;
	mailboxDir: string;
	/** 路由发起方（当前会话）身份。 */
	self: RouteEndpoint;
	/** 路由链面包屑落笔（默认 ctx.sessionManager.appendCustomEntry；测试注入）。 */
	appendRouteEntry?: (type: string, data?: unknown) => unknown;
	/** 目标会话已存在的判定（默认：registry 有记录且活窗；1.3 再补自动 spawn/adopt）。 */
	now?: () => Date;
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
		return { ok: false, error: `no live session for ${t} (its tab is gone or idle-exited); auto adopt/spawn is not implemented yet (1.3)` };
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
		error: `no live session matches ${target}; known projects: ${known.length > 0 ? known.join(", ") : "(none)"}. Auto spawn/adopt of a project steward arrives in 1.3.`,
	};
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
	if (!resolved.ok) return { ok: false, message: `Error: ${resolved.error}` };
	const record = resolved.record;

	if (deps.self.windowId && record.windowId === deps.self.windowId) {
		return { ok: false, message: "Error: target is the current window — the user is already talking to this session." };
	}

	const target = endpointOf(record);
	const targetSessionId = target.sessionId ?? sessionIdFromSessionFile(target.file ?? "");
	if (!targetSessionId) {
		return { ok: false, message: `Error: cannot address target session (${record.label}): no session id on record.` };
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
	const focused = await deps.tmux.focusTab(record.windowId);

	const lines = [
		`Routed to ${target.label} (${target.project}).`,
		`User's words delivered verbatim with inbound marker ${inMarker} (downlink ${mail.id}).`,
		`Route chain recorded: 源 ${sourceLabel} / 经 ${sourceLabel} / 达 ${target.label}${targetSessionId ? ` (${targetSessionId})` : ""} — "back to the previous one" resolves mechanically from breadcrumbs.`,
		focused
			? "Focus switched directly to the target window (single hop)."
			: `Focus switch FAILED (select-window ${record.windowId}); the message is queued — focus manually (/tabs).`,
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
- Errors (no live session / ambiguity / dead window) are explicit — auto spawn/adopt of a project steward is a later phase.`;

export function registerRouteTools(pi: ExtensionAPI, s: ExtensionState): void {
	const params = Type.Object({
		target: Type.String({
			description:
				"Absolute path of the target project directory, or the tab label (exact, or a unique prefix). Must be a LIVE session in the registry; otherwise the tool errors (auto spawn/adopt arrives later).",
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
				},
				p as RoutePlan,
			);
			return textResult(outcome.message);
		},
	};
	pi.registerTool(tool);
}
