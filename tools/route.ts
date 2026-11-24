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
import { statSync, readFileSync, existsSync } from "node:fs";
import { filePath as downlinkFilePath, type DownlinkEnvelope } from "../core/tab-env.ts";
import { sessionIdFromSessionFile } from "../domain/snapshot.ts";
import { assertDownlinkTargetAnchored } from "../context.ts";
import { listSessions } from "../infra/discovery.ts";
import { runDispatch } from "./spawn.ts";
import { writeDownlink } from "../delivery/downlink.ts";
import { emitEvent } from "../core/events.ts";
import { projectName } from "../dispatch/dispatch.ts";
import { textResult } from "../core/ui-util.ts";
import {
	BREADCRUMB_ROUTE,
	buildRouteInMarker,
	resolveRouteBack,
	writeRoute,
	type BreadcrumbRef,
	type RouteMarker,
} from "../core/breadcrumbs.ts";
import { resolveStewardRef } from "../core/breadcrumbs.ts";
export { resolveStewardRef };
import type { ExtensionState, RegistryApi, TmuxApi } from "../context.ts";
import type { TabRecord } from "../domain/ownership.ts";
import { resolveSeat, seatSetPatch } from "../domain/ownership.ts";
import { pmSeatHolder } from "../core/guards.ts";
import { demoteExistingPmSeats } from "./spawn.ts";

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
	// fresh-seat：seat:"pm" 通路需要 reconcile（同动作降席清单）+ patch（seatExplicit 写点）。
	registry: Pick<RegistryApi, "load" | "reconcile" | "patch">;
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
	/** 发件真身校验的 registry 单行读点（A 项 2026-11-20）：按 windowId 现读
	 *  一行（建席供给后的行必须现读，非派遣时快照）。缺省未注入时跳过校验
	 *  （向后兼容旧测试/调用方）；生产接线 depsFor 必注入。 */
	registryRowOf?: (windowId: string) =>
		| { windowId: string; label?: string; sessionId?: string; sessionFile?: string; releasedAt?: string }
		| undefined;
	/** 本会话条目读取（route 回发弹确认，2026-11-22：resolveRouteBack 取回切指针。
	 *  缺省未注入时跳过确认门（向后兼容旧测试）；生产接线 depsFor 必注入。 */
	routeBackEntries?: () => unknown[];
	/** 候选会话文件全文读取（SEAT-SINGLE-PM 拍板③启发式扫描；缺省 readFileSync；
	 *  测试注入。读不到返回 ""）。 */
	readSessionText?: (file: string) => string;
}

export interface RoutePlan {
	/** 绝对项目目录路径，或目标 tab 的 label（精确/唯一前缀）。 */
	target: string;
	/**
	 * 强制新建席位（fresh-seat 单，2026-11-19）："pm" = 不路由到既有活席，机械
	 * 降席重建——先降既有活正席（同 tab_spawn seat:"pm"），再全新 clean spawn
	 * （无任务书）+ seatExplicit:"pm" 写点。不传 = 现行为完全不变。
	 */
	seat?: string;
	/** 接力信封（用户原话/任务/交接说明三段署名）。可空 = 纯切现场（go 工具
	 *  走此形态；route 工具层强制必填）。 */
	message?: string;
	/** 回发弹确认（2026-11-22 d953bcc 条目②）：目标=回切指针来源且带信封时，
	 *  显式确认才放行。工具层由用户参数供给。 */
	confirm?: boolean;
}

const stripSlashes = (p: string): string => p.replace(/[\\/]+$/, "");


/**
 * 活窗候选（2026-11-21 真机三缺陷单②）：目标（项目路径 / label 精确或唯一前缀）
 * 命中的活窗记录。runRoute 用它区分「项目确无活窗 → 可 auto-provision」与
 * 「活窗在但席位不合格 → 如实报错 + 引导，绝不落供给（供给会被 guard 20 拦）」。
 */
export function liveCandidatesForTarget(
	records: TabRecord[],
	target: string,
	aliveWindowIds: ReadonlySet<string>,
): TabRecord[] {
	const t = stripSlashes(target);
	return records.filter(
		(r) => aliveWindowIds.has(r.windowId) && (stripSlashes(r.project) === t || r.label === t || (t.length > 0 && r.label.startsWith(t))),
	);
}

/**
 * 机械解析路由目标（纯函数，可单测）。匹配序：windowId 直达（@N/%N，显式指向
 * 不加席位过滤）→ 项目路径精确 → label 精确 → label 唯一前缀；只认活窗记录。
 * 0/多命中与死窗都是显式错误（不猜）。
 */
export function resolveRouteTarget(
	records: TabRecord[],
	target: string,
	aliveWindowIds: ReadonlySet<string>,
	opts?: { readSessionText?: (file: string) => string },
): { ok: true; record: TabRecord } | { ok: false; error: string } {
	const t = stripSlashes(target);
	const alive = records.filter((r) => aliveWindowIds.has(r.windowId));
	const known = [...new Set(records.map((r) => r.project))];

	// windowId 直达寻址（2026-11-21 真机三缺陷单①）：@N/%N 是显式指向——用户已经
	// 指名道姓，与 tab_close/tab_seat 的 windowId 语义一致；跳过席位过滤
	// （routeSeatEligible 只约束「项目路径/label 模糊寻址」的落点）。
	if (/^[@%]\d+$/.test(t)) {
		const byWindow = alive.filter((r) => r.windowId === t);
		if (byWindow.length === 1) return { ok: true, record: byWindow[0]! };
		return {
			ok: false,
			error:
				`no live window ${t} (window id not in the live set — the tab is gone, dead, or never registered). ` +
				`Live windows: ${aliveWindowIds.size > 0 ? [...aliveWindowIds].join(", ") : "(none)"}.`,
		};
	}

	const readText = opts?.readSessionText ?? ((f: string) => {
		try {
			return readFileSync(f, "utf8");
		} catch {
			return "";
		}
	});

	const byProject = alive.filter((r) => stripSlashes(r.project) === t);
	if (byProject.length === 1) {
		// 席位落点校验（席位修复单①，2026-11-18）：单记录捷径与多窗正席同一把尺——
		// 唯一活记录是 worker（或启发式命中的任务工人老会话）不作管家落点，
		// 报 ambiguous 风格错误（列候选 + 提示 label//seat 显式指定）。
		const rec = byProject[0]!;
		if (routeSeatEligible(rec, readText)) return { ok: true, record: rec };
		return { ok: false, error: routeSeatRejectError(rec, readText) };
	}
	if (byProject.length > 1) {
		// 席位唯一解析（SEAT-SINGLE-PM 拍板①）：多窗同项目时只认正席——统一尺
		// resolveSeat（席位修复单③：显式 > 钉座 > 启发式）。启发式不参与多窗裁决
		// （保守：无标记老记录不凭空升正席，维持既有歧义报错语义）。
		const pm = byProject.filter((r) => {
			const v = resolveSeat(r, readText);
			return v.seat === "pm" && v.source !== "heuristic";
		});
		if (pm.length === 1) return { ok: true, record: pm[0] };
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
		// 三缺陷单③（2026-11-21）：歧义报错列 project + windowId（不同项目窗共名是
		// 常态），引导 windowId 直达或完整项目路径。
		return {
			ok: false,
			error:
				`ambiguous label ${t}: ` +
				byLabelExact
					.map((r) => `"${r.label}" (${r.windowId}, ${r.project})`)
					.join(", ") +
				" — route <windowId> or the full project path instead.",
		};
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

/**
 * 席位落点校验（席位修复单①，2026-11-18）：route/go 的活记录落点必须是管家席。
 * 单记录捷径与多窗席位唯一解析同一把尺（SEAT-SINGLE-PM 拍板①③同族）：
 * - registry 有 seat 标记：pm → 合格；worker → 永不作管家落点（default-manage-all
 *   误投事故实证：项目下唯一活记录是 worker 也被当落点，任务投进工人席）；
 * - 无 seat 字段老记录/手动窗 → 保守回退启发式：会话文件带任务书痕迹（Dispatch
 *   contract / downlink 任务信封 / 派遣红线清单）者拒。文件读不到（sessionFile
 *   缺失/已被清理）→ 保守放行（老会话常态；不再为读不到的文件误伤正席）。
 *
 * 纯函数（可单测）：落点合格与否的机械判定，不含错误文案组装。
 */
export function routeSeatEligible(
	record: TabRecord,
	readText: (file: string) => string,
): boolean {
	// 席位判定优先级链（席位修复单③）：显式 /seat > 钉座 > 启发式，route 落点
	// 判定与全局统一尺 resolveSeat 同源（不再裸读 .seat）。
	return resolveSeat(record, readText).seat === "pm";
}

/** 单记录捷径不合格时的 ambiguous 风格报错（席位修复单①：列候选 + 两条例外出路）。 */
export function routeSeatRejectError(record: TabRecord, readText?: (file: string) => string): string {
	const verdict = resolveSeat(record, readText ?? (() => ""));
	return (
		`ambiguous target: the only live tab for ${record.project} is "${record.label}" (${record.windowId}), ` +
		`which is a worker seat (seat=${verdict.seat}, source=${verdict.source}) — workers are never steward targets. ` +
		"Pass the tab label of a PM-seat tab explicitly, or set its seat with /seat first."
	);
}

/* ------------------------------------------------------------------ */
/* 方案甲·route 席位目标校验（2026-11-24 用户拍板，adaptixc2 误投事故）  */
/* ------------------------------------------------------------------ */

/**
 * PM 席位不符报错（方案甲）：项目路径寻址命中非 PM 席活窗 → 报错引导两条出路
 * （route seat:"pm" 建席 / 窗口直寻显式逃生门）。纯函数（可单测）。
 */
export function routePmSeatRequiredError(
	records: TabRecord[],
	project: string,
	readText: (file: string) => string,
): string {
	const live = records.filter((r) => r.project.replace(/[\\/]+$/, "") === project.replace(/[\\/]+$/, ""));
	const listed = live.map((r) => `"${r.label}" (${r.windowId})`).join(", ");
	return (
		`Error: no PM seat is live for ${project} — route by project path targets the project manager seat only. ` +
		`Live tab(s): ${listed || "(none)"}. Fix it either way: ` +
		'(1) route { target: "<project>", seat: "pm" } force-creates the PM seat, or ' +
		'(2) address the window directly (route <@N window id> — explicit escape hatch, delivered with a ⚠ non-steward direct-delivery note), ' +
		"or /seat pm the window first."
	);
}

/**
 * 直寻逃生门标注行（方案甲）：@N/%N 或 label 直寻命中非 PM 席时，回执与事件
 * 附「⚠ 非管家席直投」标注——投递语义不变，只加可见信号。
 */
export const NON_STEWARD_DIRECT_NOTE =
	"⚠ 非管家席直投（non-steward direct delivery）: target resolved by window/label direct addressing is not a PM seat — the envelope was delivered there anyway (explicit escape hatch).";

/** 单文件 mtime（stat 失败 → epoch，排序退居末位不炸）。 */
function mtimeOf(file: string): number {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return 0;
	}
}

/**
 * 候选会话能否入座管家席（SEAT-SINGLE-PM 拍板③，纯函数）：
 * - registry 有 seat 标记：pm → 合格；worker → 永不合格；
 * - 无标记（老记录/手工会话）→ 启发式扫描文件：有任务书（Dispatch contract /
 *   downlink 任务信封）或派遣记录（enter 面包屑）或 toolPolicy 声明的 → 视为
 *   工人会话，永不作为管家复活；干净的普通会话 → 合格。
 */
export function qualifiesForPmSeat(
	seat: "pm" | "worker" | undefined,
	fileText: string,
): boolean {
	if (seat === "worker") return false;
	if (seat === "pm") return true;
	return !/"customType":"project-switch-enter"|---- Dispatch contract:|\[downlink from dispatcher|---- 不可逆操作红线清单/.test(fileText);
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
	deps: Pick<RouteDeps, "existsDir" | "listSessionsFn" | "readSessionText">,
	records: TabRecord[],
	target: string,
	aliveWindowIds: ReadonlySet<string>,
	// fresh-seat 单（2026-11-19）：route seat:"pm" 时自动供给拒绝 adopt（建席 =
	// 全新 clean spawn，保记忆的复活会让旧席语义残留），机械判据 = 显式参数，
	// 不做信封语义猜测（建议方向②否决理由见 DESIGN-final 补录）。
	opts?: { forceSpawn?: boolean },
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
	// 复活候选：registry 死记录的会话文件 ∪ 项目下列出的历史会话。席位过滤
	// （SEAT-SINGLE-PM 拍板③）：worker 标记或启发式命中的会话永不作为管家复活，
	// 取「次新的合格会话」（mtime 降序首个合格者）；全无合格者 → 全新 spawn。
	const listFn = deps.listSessionsFn ?? listSessions;
	const readText = deps.readSessionText ?? ((f: string) => {
		try {
			return readFileSync(f, "utf8");
		} catch {
			return "";
		}
	});
	const seatByFile = new Map<string, "pm" | "worker" | undefined>();
	for (const r of records) {
		if (r.sessionFile && !seatByFile.has(r.sessionFile)) seatByFile.set(r.sessionFile, r.seat);
	}
	const candidates: { file: string; m: number }[] = [];
	const seen = new Set<string>();
	if (deadFile) {
		candidates.push({ file: deadFile, m: mtimeOf(deadFile) });
		seen.add(deadFile);
	}
	try {
		for (const s of await listFn(project)) {
			if (!seen.has(s.file)) {
				seen.add(s.file);
				candidates.push({ file: s.file, m: Date.parse(s.modified) || mtimeOf(s.file) });
			}
		}
	} catch {
		/* 列举失败：退回死记录候选（保守，仍可复活） */
	}
	if (opts?.forceSpawn) {
		return { ok: true, plan: { mode: "spawn", targetCwd: project } };
	}
	candidates.sort((a, b) => b.m - a.m);
	let best: string | undefined;
	for (const c of candidates) {
		if (qualifiesForPmSeat(seatByFile.get(c.file), readText(c.file))) {
			best = c.file;
			break;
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

const ROUTE_BACK_CONFIRM_TEXT =
		"CONFIRM REQUIRED: 目标 = 你的回切指针来源（派遣方），疑似把活转回派活方。「结论交付 = 本席回复 + 看板可见，不 route 回任何人」（CHARTER-PM 主循环第 5 步，2026-11-22 拍板）；若确是派遣方追加的新任务，请带 confirm: true 重发。";

/**
 * route 回发弹确认（d953bcc 条目②，2026-11-22 拍板，纯弹确认防线）：目标解析
 * 结果 == 本会话回切指针来源（resolveRouteBack）且带信封时 → 拒绝静默执行，
 * 返回确认提示；用户显式 confirm 才放行。纯函数（可单测）。
 */
export function routeBackConfirmNeeded(i: {
	resolvedTargetSessionId?: string;
	resolvedTargetCwd?: string;
	/** resolveRouteBack(entries, self) 的结果（null = 无回切指针）。 */
	back: { sessionId?: string; cwd?: string } | null;
}): boolean {
	if (!i.back) return false;
	if (i.resolvedTargetSessionId && i.back.sessionId) return i.resolvedTargetSessionId === i.back.sessionId;
	if (i.resolvedTargetCwd && i.back.cwd) return i.resolvedTargetCwd === i.back.cwd;
	return false;
}

export async function runRoute(
	deps: RouteDeps,
	plan: RoutePlan,
): Promise<{ ok: boolean; message: string; marker?: RouteMarker }> {
	// SEAT-SINGLE-PM 拍板②·两工具方案（2026-11-16 用户改拍）：route 强制信封，
	// 纯切现场走 go 工具（runRoute 的空 message 形态仅供 go 复用）。
	const hasMessage = Boolean(plan.message && plan.message.trim());
	// fresh-seat 单（2026-11-19）：seat:"pm" = 强制新建席位（与 tab_spawn
	// seat:"pm" 同语义：先降既有活正席，再全新 clean spawn + seatExplicit:"pm"）。
	const seatPm = (plan.seat ?? "").toLowerCase() === "pm";

	// 目标解析（机械，不猜）：存活集来自单次 list-windows（不信 registry 滞后态）
	const records = deps.registry.load();
	const windows = await deps.tmux.listWindows();
	const aliveWindowIds = new Set(windows.filter((w) => !w.dead).map((w) => w.windowId));
	// %N 形态预翻译（tmux pane id）：活窗里 paneId 命中 → 改用其 windowId 形态。
	const rawTarget = plan.target.trim();
	const normTarget = /^%\d+$/.test(rawTarget)
		? (windows.find((w) => w.paneId === rawTarget)?.windowId ?? rawTarget)
		: rawTarget;
	const resolved0 = resolveRouteTarget(records, normTarget, aliveWindowIds, {
		// 席位修复单①：单记录捷径的启发式扫描用同一读点（测试可注入）。
		...(deps.readSessionText ? { readSessionText: deps.readSessionText } : {}),
	});
	let resolved: ReturnType<typeof resolveRouteTarget> = resolved0;
	let target: RouteEndpoint | undefined;
	let provisioned: ProvisionPlan["mode"] | undefined;
	let demoted: { label: string; windowId: string; from: string }[] = [];
	// 方案甲·席目标校验（2026-11-24 拍板）：多活席消歧后任意活窗均放行曾致误投
	// 工人席（adaptixc2 @137 实例）。口径：
	// - 项目路径寻址：只接受 PM 席——单 worker 记录（既有 routeSeatEligible 捷径）
	//   与多活席含 PM 席（pmSeatHolder 同尺）均按 PM 判；无 PM 席 → 报错引导
	//   （seat:"pm" 建席 / 直寻逃生门），绝不落供给（供给被 guard 20 拦）；
	// - @N/%N 或 label 直寻：显式逃生门保留放行，但回执/事件附 ⚠ 非管家席直投标注。
	const readTextDflt = deps.readSessionText ?? ((f: string) => {
		try {
			return readFileSync(f, "utf8");
		} catch {
			return "";
		}
	});
	// 直寻判定：@N/%N 或非路径形态（label）= 用户显式指定窗；路径 = 项目管家寻址。
	const isDirectAddressing = /^[@%]\d+$/.test(normTarget) || !normTarget.startsWith("/");
	// 直寻逃生门标注（方案甲②，resolved.ok 分支内判定置位）。
	let nonStewardDirect = false;
	if (!resolved.ok && !seatPm) {
		const cands = liveCandidatesForTarget(records, normTarget, aliveWindowIds);
		if (cands.length > 0) {
			const listed = cands.map((c) => `"${c.label}" (${c.windowId}, ${c.project})`).join(", ");
			// 方案甲：路径寻址（非直寻）命中非 PM 席 → PM 专用引导（seat:"pm" 建席 /
			// 直寻逃生门）；label 寻址是用户显式指定，维持既有 ambiguous/引导口径。
			const guidance = isDirectAddressing
				? "auto-provision is NOT attempted while a live tab holds it. " +
					"Fix the seat with /seat pm in that window, or route <windowId> to address it directly."
				: routePmSeatRequiredError(records, normTarget, readTextDflt) +
					" Auto-provision is NOT attempted while a live tab holds it.";
			return {
				ok: false,
				message:
					`Error: ${resolved.error} A live tab exists for this target: ${listed} — ${guidance}`,
			};
		}
	}
	if (resolved.ok) {
		let record = resolved.record;
		if (deps.self.windowId && record.windowId === deps.self.windowId) {
			return { ok: false, message: "Error: target is the current window — the user is already talking to this session." };
		}
	// 方案甲①：路径寻址且项目多活席含 PM 席 → 自动选 PM 席（pmSeatHolder 与
		// 多窗正席解析同尺：seat=pm 且非启发式）。路径寻址下唯一活记录非 PM 时
		// resolveRouteTarget 的 routeSeatEligible 捷径已报错，不会到这。
		if (!isDirectAddressing && !seatPm && resolved.ok) {
			const holder = pmSeatHolder(records, resolved.record.project);
			if (holder && holder.windowId !== resolved.record.windowId) {
				const re = resolveRouteTarget(records, holder.windowId, aliveWindowIds, { readSessionText: readTextDflt });
				if (re.ok) {
					resolved = re; // 用 PM 行重算 target（下方分支照常执行）
					record = resolved.record;
				}
			}
		}
		// 直寻逃生门标注（方案甲②）：@N/%N 或 label 直寻命中非 PM 席 → 回执/事件附
		// ⚠ 非管家席直投标注（投递语义不变，只加可见信号）。
		if (isDirectAddressing) {
			const v = resolveSeat(resolved.record, readTextDflt);
			nonStewardDirect = v.seat !== "pm";
		}
		// 回发弹确认（d953bcc 条目②，2026-11-22）：带信封 route 的目标 = 本会话回切
		// 指针来源（resolveRouteBack）→ 疑似把活递回派活方（实错型 2026-11-22）。
		// 不静默执行：返回确认提示，显式 confirm 才放行。纯切现场（go）不带信、
		// 不受此门（go 的 runRoute message 为空，门内不查）。
		if (hasMessage && !plan.confirm && deps.routeBackEntries) {
			const back = resolveRouteBack(deps.routeBackEntries() as never[], {
				...(deps.self.sessionId ? { sessionId: deps.self.sessionId } : {}),
				...(deps.self.project ? { cwd: deps.self.project } : {}),
			});
			const targetSessionGuess = record.sessionId ?? sessionIdFromSessionFile(record.sessionFile ?? "");
			if (routeBackConfirmNeeded({
				...(targetSessionGuess ? { resolvedTargetSessionId: targetSessionGuess } : {}),
				resolvedTargetCwd: record.project,
				back,
			})) {
				return { ok: false, message: `Error: ${ROUTE_BACK_CONFIRM_TEXT}` };
			}
		}
		if (!seatPm) {
			target = endpointOf(record);
		}
	}
	if (!resolved.ok || seatPm) {
		// P1 1.3 自动供给：项目无活会话 → 机械 spawn/adopt（§9 生命周期），路由不因
		// 「那边还没人」而失败；失败如实报告不静默。
		// fresh-seat：seat:"pm" 时同动作降席（tab_spawn seat:"pm" 同序：先降再派），
		// 降席失败如实报错中止（不留两席）；建席目标项目取活记录路径（label 目标
		// 在活席命中时失去路径信息）。
		const provTarget = seatPm && resolved.ok ? resolved.record.project : plan.target;
		if (seatPm) {
			const r = await demoteExistingPmSeats(deps, provTarget);
			if (r.error) return { ok: false, message: r.error };
			demoted = r.demoted;
		}
		const provisioned1 = await planAutoProvision(deps, records, provTarget, aliveWindowIds,
			seatPm ? { forceSpawn: true } : undefined);
		if (!provisioned1.ok) return { ok: false, message: `Error: ${resolved.ok ? "freshSeat request conflicts with the resolved live seat" : resolved.error} ${provisioned1.error}` };
		const provision = deps.provision;
		if (!provision) return { ok: false, message: "Error: auto-provision unavailable in this context." };
		const prov = await provision(provisioned1.plan);
		if (!prov.ok || !prov.windowId) {
			return { ok: false, message: `Error: auto-provision failed (${provisioned1.plan.mode} ${provisioned1.plan.targetCwd}) — ${prov.message}` };
		}
		provisioned = provisioned1.plan.mode;
		const seatProject = provisioned1.plan.targetCwd;
		target = {
			label: prov.label ?? projectName(seatProject),
			project: seatProject,
			...(prov.sessionId ? { sessionId: prov.sessionId } : {}),
			...(prov.sessionFile ? { file: prov.sessionFile } : {}),
			windowId: prov.windowId,
		};
		// fresh-seat 显式建席写点（tab_spawn seat:"pm" 同款）：供给成功后写
		// seatExplicit:"pm"（last-write-wins，不被后续 clear/重判翻转）+ 事件留痕。
		if (seatPm) {
			const patched = deps.registry.patch(target.windowId!, seatSetPatch("pm"));
			emitEvent({
				type: "system",
				subtype: "seat-set",
				tab: target.label,
				project: seatProject,
				...(prov.sessionId ? { sessionId: prov.sessionId } : {}),
				windowId: prov.windowId,
				action: "pm",
				from: { seat: "pm", source: "pinned" },
				to: patched ? resolveSeat(patched) : { seat: "pm", source: "explicit" },
				by: "agent:route seat=pm",
			});
		}
	}
	if (!target) return { ok: false, message: "Error: target resolution failed without an error message (unreachable)." };

	const targetSessionId = target.sessionId ?? sessionIdFromSessionFile(target.file ?? "");
	if (!targetSessionId) {
		return { ok: false, message: `Error: cannot address target session (${target.label}): no session id on record.` };
	}

	const at = (deps.now ?? (() => new Date()))().toISOString();
	const sourceLabel = deps.self.label || projectName(deps.self.project);
	const inMarker = hasMessage ? buildRouteInMarker(sourceLabel, at) : "";

	// 发件寻址真身校验（2026-11-20 route 落信校验补装单；与 tab_message 的
	// assertDownlinkTargetAnchored 同款，真机首例：steward→PM route 声称成功但
	// 信未落邮箱，dead-letter 出现 targetSessionId:None 幽灵信）。带话路由时，
	// 寻址产物必须锦定 registry 真身——活行（未 release）且 sessionId/sessionFile
	// 与之匹配；单行读点走 deps.registryRowOf（接线层注入，向后兼容旧测试/调用方：
	// 未注入时跳过校验；生产接线 depsFor 必注入）。校验不过 → route 如实报错：
	// 信未落盘、不记面包屑、不落账、不切焦点，不留「面包屑记了链路但信丢了」的
	// 假成功。纯切现场（go 形态）无落信，不在此扩口径（送达另一层——活窗但无
	// ctl——按现状保留）。
	if (hasMessage && deps.registryRowOf) {
		const row = deps.registryRowOf(target.windowId!);
		const anchorError = assertDownlinkTargetAnchored(row ? [row] : [], target.windowId!, targetSessionId);
		if (anchorError)
			return {
				ok: false,
				message:
					`Error: route delivery failed — envelope NOT written to mailbox (target ${target.label}, ` +
					`project ${target.project}, resolved sessionId '${targetSessionId}'). ${anchorError}`,
			};
	}

	// 入站下行（仅带话路由）：标记行 + 用户原话 verbatim（原话只下行，路由者评论不下传）；
	// 纯切现场零下行——机械原语不带任何内容。
	const mail = hasMessage
		? writeDownlink(deps.mailboxDir, {
				targetSessionId,
				at,
				sender: {
					label: sourceLabel,
					project: deps.self.project,
					...(deps.self.sessionId ? { sessionId: deps.self.sessionId } : {}),
				},
				text: `${inMarker}\n${plan.message}`,
		  })
		: undefined;

	// 写后落盘确认（2026-11-20 夜真机实证：tab_message 同源假成功，route 落信
	// 口径对齐）：信文件必须真实存在于 deps.mailboxDir，否则如实报错——不记
	// 面包屑、不落账、不切焦点，不留「信丢了但链路显示成功」。
	if (hasMessage && mail) {
		const mailPath = downlinkFilePath(deps.mailboxDir, mail.id);
		if (!existsSync(mailPath))
			return {
				ok: false,
				message:
					`Error: route delivery failed — envelope NOT written to mailbox (resolved sessionId '${targetSessionId}', ` +
					`expected ${mailPath}). Post-write verification failed; no breadcrumb, no ledger, no focus switch.`,
			};
	}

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
		// 方案甲②：直寻逃生门命中非 PM 席 → 事件留痕（回执同标）。
		...(nonStewardDirect ? { nonStewardDirect: true } : {}),
		...(mail ? { downlinkId: mail.id } : {}),
	}, { text: hasMessage ? plan.message! : "" });

	// 焦点直达：单次 select-window，不经过任何第三方窗口
	const focused = await deps.tmux.focusTab(target.windowId!);

	const lines = [
		`Routed to ${target.label} (${target.project})${provisioned ? ` — session auto-provisioned (${provisioned === "adopt" ? "adopted latest session, memory preserved" : "fresh spawn, no task book"})` : ""}.`,
		hasMessage
			? `User's words delivered verbatim with inbound marker ${inMarker} (downlink ${mail!.id}).`
			: "Switched focus to this session; NO message was delivered — do not assume the target received anything (已切现场，未投递任何消息).",
		`Route chain recorded: 源 ${sourceLabel} / 经 ${sourceLabel} / 达 ${target.label}${targetSessionId ? ` (${targetSessionId})` : ""} — "back to the previous one" resolves mechanically from breadcrumbs.`,
		focused
			? "Focus switched directly to the target window (single hop)."
			: `Focus switch FAILED (select-window ${target.windowId})${hasMessage ? "; the message is queued — focus manually (/tabs)." : "; focus manually (/tabs)."}`,
	];
	if (hasMessage) {
		lines.push(
			"Your reply stays in this session (steward) — do not send commentary to the target; the user's original words travel down only.",
		);
	}
	// 方案甲②：直寻逃生门命中非 PM 席 → 回执附「⚠ 非管家席直投」标注行
	// （事件层 nonStewardDirect 同源判定；投递语义不变，只加可见信号）。
	if (nonStewardDirect) {
		lines.push(NON_STEWARD_DIRECT_NOTE);
	}
	if (seatPm) {
		lines.push(
			`Fresh PM seat created (seatExplicit="pm") for ${target.project}` +
				(demoted.length
					? `; previous PM seat(s) demoted to worker in the same action: ${demoted.map((d) => `"${d.label}" (${d.windowId}, was ${d.from})`).join(", ")}`
					: "") +
				".",
		);
	}
	return { ok: true, message: lines.join("\n"), marker };
}

const ROUTE_DESCRIPTION = `Hand a relay envelope to another project's live session and switch the user's focus directly to its window (带话切换).

Use when the conversation should CONTINUE with the target session (routing). For a pure focus switch with NO message, use the \`go\` tool instead. Use tab_spawn for unattended task dispatch. Zero judgment here: deciding WHETHER to route is yours (charter); this tool only mechanically transfers.

Mechanics:
- envelope carries the relay envelope verbatim (组装纪律见 CHARTER-PM「接 route」节) — typically three signed sections: [交接说明·给用户] / [任务·给项目管家] / [原话引用·用户]. Never rewritten, never annotated; your commentary stays in your own session. The target receives "[routed-in·<time>·<your-label>]" + the envelope text.
- A route breadcrumb (源/经/达) is written to your session; "go back to the previous one" resolves mechanically from it.
- The route edge is recorded mechanically in the event log (steward-side ledger).
- Ambiguity and self-routing errors are explicit; auto-provisioning failures are reported honestly (no half-created session is hidden). Seat gate (方案甲 2026-11-24): addressing by PROJECT PATH targets the project's PM seat only — if no PM seat is live, route errors with guidance (route seat:"pm" to force-create the seat, or address the window directly); if several live tabs hold the project, the PM seat is selected automatically. Window id (@N/%N) or label direct addressing is an explicit escape hatch: it bypasses the seat gate but the receipt carries a "⚠ 非管家席直投 (non-steward direct delivery)" note and the route event records nonStewardDirect: true. A live tab that fails seat filtering blocks auto-provision and errors with guidance (/seat pm or route <windowId>).
- seat: "pm" = force-create the project's PM seat (freshSeat): never routes to an existing live seat — live PM seat(s) are demoted to worker in the same action (mirrors tab_spawn seat:"pm"), then a fresh clean spawn (no task book) is created and recorded seatExplicit:"pm"; auto-provision refuses adopt under this flag. Existing behavior is unchanged when seat is omitted.`;

const GO_DESCRIPTION = `Pure focus switch to a target project's live session, without carrying any message (纯切换到目标项目现场，不携带任何消息).

Resolves the target exactly like route (window id @N/%N direct → registry project path → label → unique prefix; several live tabs of the same project resolve to the PM seat), auto-provisions when nobody is live (fresh spawn, or adopt of its latest PM-eligible session to preserve memory), writes the route breadcrumb (回切指针照旧), and switches focus with a single select-window. NOTHING is delivered to the target; the success reply explicitly states that no message was delivered. To hand over words or a relay envelope, use route; for unattended task dispatch, use tab_spawn.`;

/** route 空信封拒绝（两工具方案：没话就没信封——纯切现场请用 go）。 */
export function emptyEnvelopeError(): string {
	return "Error: route requires a relay envelope (message must not be empty) — it carries the user's words / task / handover note to the target session. For a pure focus switch with nothing to deliver, use the `go` tool instead.";
}

/**
 * fresh-seat 单（2026-11-19）：route seat 参数校验（纯函数）。只有 "pm"
 * （大小写不敏感）；不传/空 = 现行为完全不变。语义与 tab_spawn seat:"pm"
 * 对齐：显式建席（降席重建），遇冲突如实报错，不猜不降级。
 */
export function routeSeatError(seat: string | undefined): string | undefined {
	if (!seat) return undefined;
	const normalized = seat.trim().toLowerCase();
	if (normalized !== "pm") {
		return `Error: route seat only accepts "pm" (got "${seat}") — it force-creates the project's PM seat (demote live PM seats, fresh clean spawn, seatExplicit="pm"). For routing to the existing seat, omit seat; for a pure focus switch, use the ` + "`go` tool instead.";
	}
	return undefined;
}


export function registerRouteTools(pi: ExtensionAPI, s: ExtensionState): { depsFor: (ctx: ExtensionContext) => RouteDeps } {
	const params = Type.Object({
		target: Type.String({
			description:
				"Absolute path of the target project directory, the tab label (exact, or a unique prefix), or the window id (@N or %N — direct addressing). Seat gate: project-path addressing targets the project's PM seat only (no live PM seat → error with guidance: route seat:\"pm\" force-creates the seat, or address the window directly; several live tabs → the PM seat is selected automatically). Window id / label direct addressing is the explicit escape hatch — it bypasses the seat gate but the receipt carries a ⚠ non-steward direct-delivery note. A LIVE session routes directly; a project with no live session is auto-provisioned (fresh spawn, or adopt of its latest PM-eligible session to preserve memory — no task book attached; behavior is governed by the project's own AGENTS.md). If a live tab exists but is not a PM seat, route fails with guidance (use /seat pm or route <windowId>) instead of auto-provisioning.",
		}),
		envelope: Type.String({
			description:
				"The relay envelope, verbatim — the exact text to hand over (接力信封；组装纪律见 CHARTER-PM「接 route」节，典型三段署名：[交接说明·给用户]/[任务·给项目管家]/[原话引用·用户]). Do not paraphrase, summarize, or append your own commentary; commentary stays in your session. For a pure focus switch with nothing to deliver, use the `go` tool instead.",
		}),
		seat: Type.Optional(
			Type.String({
				description:
					'"pm" = force-create this project\'s PM seat (freshSeat): never routes to an existing live seat — live PM seat(s) are demoted to worker in the same action (mirrors tab_spawn seat:"pm"), then a fresh clean spawn (no task book) is created and recorded seatExplicit:"pm"; auto-provision refuses adopt under this flag. Only "pm" is accepted; omit for the existing routing behavior.',
			}),
		),
		confirm: Type.Optional(
			Type.Boolean({
				description:
					"Explicit confirmation to route BACK to your dispatcher (target == your route-back pointer source while carrying an envelope). Without it the tool returns a confirmation prompt instead of executing — conclusion delivery = your own reply + board visibility, never route back to the dispatcher (CHARTER-PM 主循环第 5 步). Confirm ONLY when the dispatcher genuinely appended a new task.",
			}),
		),
	});

	/** 共用 deps 组装（route/go 工具与 /route 用户命令同一解析/供给/面包屑/焦点管线）。 */
	const depsFor = (depsCtx: ExtensionContext): RouteDeps => ({
		tmux: s.tmux,
		registry: s.registry,
		mailboxDir: s.mailboxDir,
		self: {
			label: projectName(depsCtx.cwd),
			project: depsCtx.cwd,
			sessionId: depsCtx.sessionManager.getSessionId(),
			file: depsCtx.sessionManager.getSessionFile(),
			windowId: s.myTmuxWindowId,
		},
		appendRouteEntry: (type, data) => pi.appendEntry(type, data),
		// A 项（2026-11-20）：发件真身校验的 registry 行读点（单行即时读，非
		// 派遣时的 records 快照——建席路径供给后的行必须现读）。
		registryRowOf: (windowId: string) =>
			s.registry.load().find((r) => r.windowId === windowId),
		// 回发弹确认读点（2026-11-22 d953bcc 条目②）：本会话条目 → resolveRouteBack。
		routeBackEntries: () => depsCtx.sessionManager.getEntries(),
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
					cwd: depsCtx.cwd,
					sessionId: depsCtx.sessionManager.getSessionId(),
					file: depsCtx.sessionManager.getSessionFile(),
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
	});

	const routeTool: ToolDefinition<typeof params> = {
		name: "route",
		label: "Route conversation",
		description: ROUTE_DESCRIPTION,
		parameters: params,
		async execute(_id, p, _signal, _onUpdate, ctx) {
			// 两工具方案（SEAT-SINGLE-PM 拍板②改拍，2026-11-16）：信封必填——
			// 没话就没信封，纯切现场走 go（「route 了但没带话」在 schema 上不可表达）。
			if (!p.envelope || !p.envelope.trim()) {
				return textResult(emptyEnvelopeError());
			}
			const seatErr = routeSeatError(p.seat as string | undefined);
			if (seatErr) return textResult(seatErr);
			const outcome = await runRoute(depsFor(ctx), {
				target: p.target,
				message: p.envelope,
				...(p.seat ? { seat: p.seat as string } : {}),
				...(p.confirm === true ? { confirm: true } : {}),
			});
			return textResult(outcome.message);
		},
	};
	pi.registerTool(routeTool);

	// go —— 纯切现场（SEAT-SINGLE-PM 拍板②改拍）：零投递，复用 route 的解析/
	// 供给/面包屑/焦点全部既有机械；返回显式声明「已切现场，无投递」。
	const goParams = Type.Object({
		target: Type.String({
			description:
				"Absolute path of the target project directory, the tab label (exact, or a unique prefix), or the window id (@N or %N — direct addressing). Seat gate (same as route): project-path addressing targets the project's PM seat only (no live PM seat → error with guidance: /seat pm or go <windowId>; several live tabs → the PM seat is selected automatically). Window id / label direct addressing is the explicit escape hatch — it bypasses the seat gate but the receipt carries a ⚠ non-steward direct-delivery note. A LIVE session goes directly; a project with no live session is auto-provisioned (fresh spawn, or adopt of its latest PM-eligible session to preserve memory — no task book attached; behavior is governed by the project's own AGENTS.md). If a live tab exists but is not a PM seat, the switch fails with guidance (use /seat pm or go <windowId>) instead of auto-provisioning.",
		}),
	});
	const goTool: ToolDefinition<typeof goParams> = {
		name: "go",
		label: "Go to project",
		description: GO_DESCRIPTION,
		parameters: goParams,
		async execute(_id, p, _signal, _onUpdate, ctx) {
			const outcome = await runRoute(depsFor(ctx), { target: p.target });
			return textResult(outcome.message);
		},
	};
	pi.registerTool(goTool);

	// M4（补录六十二拍板）：/route 用户命令复用同一 deps 管线（commands-convocation
	// 经 deps 注入；不提升为模块级单例，闭包态红线同 commands-project 先例）。
	return { depsFor };
}
