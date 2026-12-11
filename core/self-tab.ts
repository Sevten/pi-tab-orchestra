/**
 * self-tab — tab 身份单账本收敛（BACKLOG 3b45982，2026-11-22 用户拍板）。
 *
 * 身份双账本病根（registry 行=系统侧活账本 vs PI_TAB_ORCHESTRA_TAB env=进程侧
 * 出生快照）漂移三次翻车（11-17 门禁误伤、33e8a86 board-scope、handlers idle 自杀
 * 对 PM 供给行照装）。拍板：registry 行 = 唯一身份对象；env 派遣标记退役
 *（不做兼容层——不留 env 兜底链、不留双读迁移期）。
 *
 * 三个具名谓词分离出生/现势，词汇层消灭「问现势答出生」歧义：
 * - selfTabRecord()：单一 resolver——windowId（session_start 探明后缓存于
 *   s.myTmuxWindowId）→ registry 行。无 tmux、
 *   无窗、无行（未派遣/未纳管）= null，各消费点按 null 自定语义。
 * - dispatchedForm()：出生/纪律面——本进程是否以派遣形态出生（行有 dispatched 标记
 *   即成立；PM 供给形态**也**受管：预算提醒/违规门/监督门/snapshot/error-watcher）。
 * - roleOf()：角色/现势面——resolveRole 口径（单字段，缺省 worker）。消费：
 *   idle 自杀装表、看板作用域、章程注入、监督门。
 *
 * 红线：禁止消费点直读 env 派遣标记；身份类消费全走本模块。
 */
import { adapter } from "../infra/tmux-adapter.ts";
import {openRegistry, registryPath, type TabRecord} from "../domain/registry.ts";
import {resolveRole} from "../domain/role.ts";
import {selfDeliverSessionIds} from "../domain/projection.ts";
import { debugLog } from "./debug.ts";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../core/events.ts";
import { resolveStateRoot } from "../domain/dispositions.ts";

export interface SelfTabIdentity {
	/** registry 行（唯一身份对象）。 */
	record: TabRecord;
	/** 行内身份快照（便捷取用；label 兜底由调用方决定）。 */
	label: string;
	mailbox?: string;
	/** 归属项目（origin-retire 单：投递/告警收件人解析的判据来源）。 */
	project?: string;
	role?: "pm" | "worker";
}

/** 行 → 身份投影（纯；所有字段消费都经它，不在消费点裸摸行）。 */
export function selfIdentityOf(record: TabRecord): SelfTabIdentity {
	return {
		record,
		label: record.label,
		mailbox: record.mailbox,
		project: record.project,
		role: record.role,
	};
}

/**
 * 单一 resolver：本进程所在 tmux 窗口 → registry 行（**同步**读；windowId 由调用方
 * 注入——session_start 已探明 s.myTmuxWindowId，事件边界不可 await tmux 探测）。
 * - windowId 缺（无 tmux / 未探明）→ null（报错语义：非 tab 场地，调用方自定）;
 * - registry 无行 → null（未被派遣也未被纳管）。
 * 按需重读 registry（毫秒级文件读，调用点均为事件/工具边界，无热路径；行的
 * patch/adopt 变更天然生效，不需要失效机制）。
 */
export function selfTabRecord(opts?: {
	/** physical tmux key of THIS process's window (probed at session_start) */
	tmuxWindowId?: string;
	registryFile?: string;
}): SelfTabIdentity | null {
	const windowId = opts?.tmuxWindowId;
	if (!windowId) return null;
	try {
		// Physical join behind the adapter (leg 2 part C): the consumption layer
		// never joins the raw registry on windowId directly.
		const rec = adapter().rowByWindowId(windowId);
		return rec ? selfIdentityOf(rec) : null;
	} catch (err) {
		debugLog("[pi-tab-orchestra self-tab]", `registry read failed: ${err instanceof Error ? err.message : String(err)}`);
		return null;
	}
}

/** 会话文件 → registry 行（sessionFile 匹配口径同 pinnedRoleOf）。 */
export function selfTabRecordBySession(
	sessionId: string | undefined,
	opts?: { registryFile?: string },
): SelfTabIdentity | null {
	if (!sessionId) return null;
	try {
		const rec = openRegistry(opts?.registryFile ?? registryPath()).load().find(
			(t) => t.sessionId === sessionId || (t.sessionFile?.includes(sessionId) ?? false),
		);
		return rec ? selfIdentityOf(rec) : null;
	} catch (err) {
		debugLog("[pi-tab-orchestra self-tab]", `registry read failed: ${err instanceof Error ? err.message : String(err)}`);
		return null;
	}
}

/**
 * 出生/纪律面谓词：本进程以派遣形态出生（registry 行有 dispatched 哨兵）。
 * 纯工人与 PM 供给形态都成立——纪律面（预算提醒/违规门/监督门取 dispatched 维度/
 * snapshot dispatched 标记/error-watcher 装配）照常管理。
 * null 行（origin/手工窗）= false。registry 不可读按 false（保守：纪律件不装）。
 */
export function dispatchedForm(self: SelfTabIdentity | null): boolean {
	// origin-retire 单（2026-12-02）：派遣形态哨兵 = 行 dispatched 标记（出身字段
	// 退役，PM 供给形态照旧受管）。
	return Boolean(self?.record.dispatched);
}

/**
 * 角色/现势面谓词：本会话的角色三态（origin | pm | worker）。null 行 = 无身份进程。
 * resolveRole 口径（单字段，缺省 worker）。消费：idle 自杀装表、看板作用域、
 * 章程注入、监督门。
 *
 * 【无身份≠PM（2026-11-24 用户拍板）】null 行语义从 "origin" 改为 "worker"：
 * registry 无本会话行的进程 = 本扩展看不见的手动 pi——它不是派遣方（origin 的
 * 本义），更不该被当 PM 管束（预算闸/监督门/章程全装上=比裸 pi 还受限的怪态，
 * 实证：认领建行缺陷期用户手动窗被预算闸锁死无法干活）。无身份进程按裸 pi 语义
 * 放行：零约束、零监督、零章程；代价 = 不被看板看见、不收投递（本来就是）。
 * fail-closed 的正确位置是认领建行（落行后角色可判），不是把无行猜成 origin。
 */
export function roleOf(self: SelfTabIdentity | null): "pm" | "worker" {
	if (!self) return "worker";
	return resolveRole(self.record);
}

/**
 * 身份行 → TabMarker 形状（面包屑优先的解析函数仍收 TabMarker 兜底入参；
 * env 标记退役后由 registry 行构造，纯适配无读取）。
 */
export function markerFromIdentity(self: SelfTabIdentity | null): TabMarkerLike | null {
	// origin-retire (2026-12-02): the origin coordinates no longer come from a
	// row value - the origin sessionId = the report recipient (reportTarget,
	// the attribution key); breadcrumb coordinates share the error-mail source.
	if (!self?.record.dispatched) return null;
	return {
		v: 1,
		origin: { cwd: "", sessionId: self.record.reportTarget ?? "" },
		label: self.label,
		mailbox: self.mailbox ?? "",
	};
}

/** TabMarker 的结构子集（dispatch.TabMarker 形状；避免 core→dispatch 上引边）。 */
export interface TabMarkerLike {
	v: number;
	origin: { cwd: string; sessionId: string; file?: string };
	label: string;
	mailbox: string;
}

/* ------------------------------------------------------------------ */
/* caller 身份单一 resolver（board-ledger-unify 单①，2026-11-29）        */
/* ------------------------------------------------------------------ */

/**
 * Seat exclusion set (self-caused change exclusion unit, 2026-12-08): the
 * change-key exclusion set for a PM seat = the caller's own session id PLUS
 * every worker session dispatched by this SEAT (lineage to the role seat, not
 * one sessionId — identity-key-closure deliverable 3). Sourcing: registry rows
 * whose dispatch-time reportTarget === a session id that ever held this seat
 * (the caller's own sid, or the same project's current PM row session). Rows
 * without a session id contribute nothing (nothing to exclude). Pure read;
 * unreadable registry = caller-only set (fail-closed to the 11-22 behavior).
 */
export function seatExcludeSessionIds(sid: string, rows?: readonly TabRecord[]): ReadonlySet<string> {
	const out = new Set<string>(sid ? [sid] : []);
	try {
		const reg = rows ?? openRegistry(registryPath()).load();
		// Seat anchor sessions: the caller itself plus every session that ever
		// dispatched INTO the caller's project — i.e. the originSessionIds of
		// spawn events whose target row belongs to the caller's project. This is
		// the event-sourced seat lineage (identity-key-closure deliverable 3):
		// the registry no longer carries past PM session ids after a reload, but
		// spawn events do. Covers the PM-reload case: old workers' reportTarget
		// points at the previous PM session id of the same seat.
		const callerRow = reg.find((t) => (t.sessionId ?? "").trim() === sid);
		const callerProject = callerRow?.project ?? undefined;
		const anchors = new Set<string>(sid ? [sid] : []);
		if (callerProject) {
			const eventsDir = join(resolveStateRoot(), "events");
			try {
				for (const slug of readdirSync(eventsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
					for (const e of readEvents(join(eventsDir, slug))) {
						if (e.type !== "spawn") continue;
						if (typeof e.project !== "string" || e.project !== callerProject) continue;
						const origin = (e as { originSessionId?: unknown }).originSessionId;
						if (typeof origin === "string" && origin.trim()) anchors.add(origin.trim());
					}
				}
			} catch {
				/* events blind: registry-only anchors (reportTarget rows still matched) */
			}
		}
		for (const t of reg) {
			const target = (t.reportTarget ?? "").trim();
			const tsid = (t.sessionId ?? "").trim();
			if (target && tsid && anchors.has(target)) out.add(tsid);
		}
	} catch {
		/* registry blind: caller-only set (fail-closed to pre-unit behavior) */
	}
	return out;
}

/**
 * caller 身份单一 resolver（board-ledger-unify 单①）：注入链（pushBoard）与
 * 工具链（tab_board）此前各自拼 sid/self/selfExclude——两链取数前置参数集
 * 曾分叉（根因见 docs/DESIGN-final 对应拍板），归一边界含「取数前置参数」。本函数是两链共用的唯一
 * 身份装配出口：
 * - sid 统一为 `lastSessionId ?? ctx.getSessionId()`（注入链既有 /new 安全网
 *   口径；工具链以 ctx 为真值传入，调用方注入 lastSessionId 后两链同序）；
 * - self = selfTabRecordBySession(sid)——sessionId 是对账主键（sessionFile
 *   uuid 段跨进程稳定），命中即用；未命中不再做 windowId 兜底（对账键不漂移：
 *   未命中 = 无排除，保守不虚设——manual 窗本无自产回路，winId 键会漂）。
 * - selfExclude = self 在场时 selfDeliverSessionIds(判定 sid)（自产回执
 *   免记，2026-11-22 单口径不变）；不在场 = 空集（不排除）。
 * 纯装配：读 registry（毫秒级），零 LLM，零写路径。
 */
export interface CallerIdentity {
	/** 两链统一会话 id（lastSessionId ?? ctx id；两链同序）。 */
	sid: string;
	/** self-tab 单一 resolver 产物（null = 无身份进程）。 */
	self: SelfTabIdentity | null;
	/** 自产回执排除集（self 在场 = 判定 sid 集；不在场 = 空集）。 */
	selfExclude: ReadonlySet<string>;
	/** 席位排除集（self-caused change exclusion 单，2026-12-08）：判变键排除集 =
	 *  本 sessionId ∪ 本席位名下全部工人 sessionId（血缘随席位）。selfExclude 的
	 *  超集——deliver 免记继续消费 selfExclude（11-22 单口径），判变键消费本集。 */
	seatExclude: ReadonlySet<string>;
	/** 本会话自身会话 id（指纹层豁免/呈现面用；= sid 本身，取别名以明语义）。 */
	selfOrigin?: string;
}

export function resolveCallerIdentity(
	ctxSid: string,
	opts?: { lastSessionId?: string },
): CallerIdentity {
	const sid = opts?.lastSessionId ?? ctxSid;
	const self = selfTabRecordBySession(sid);
	return {
		sid,
		self,
		selfExclude: self ? selfDeliverSessionIds(sid) : new Set<string>(),
		// Seat set: computed for any identified caller (PM seats get their workers;
		// worker/unknown callers get a caller-only set — same as selfExclude).
		seatExclude: seatExcludeSessionIds(sid),
		...(self ? { selfOrigin: sid } : {}),
	};
}
