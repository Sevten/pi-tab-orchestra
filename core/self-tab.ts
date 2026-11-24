/**
 * self-tab — tab 身份单账本收敛（BACKLOG 3b45982，2026-11-22 用户拍板）。
 *
 * 身份双账本病根（registry 行=系统侧活账本 vs PI_TAB_ORCHESTRA_TAB env=进程侧
 * 出生快照）漂移三次翻车（11-17 门禁误伤、33e8a86 board-scope、handlers idle 自杀
 * 对 PM 供给席照装）。拍板：registry 行 = 唯一身份对象；env 派遣标记退役
 *（不做兼容层——不留 env 兜底链、不留双读迁移期）。
 *
 * 三个具名谓词分离出生/现势，词汇层消灭「问现势答出生」歧义：
 * - selfTabRecord()：单一 resolver——windowId（session_start 探明后缓存于
 *   s.myTmuxWindowId）→ registry 行。无 tmux、
 *   无窗、无行（未派遣/未纳管）= null，各消费点按 null 自定语义。
 * - dispatchedForm()：出生/纪律面——本进程是否以派遣形态出生（行有 originSessionId
 *   即成立；PM 供给形态**也**受管：预算提醒/违规门/监督门/snapshot/error-watcher）。
 * - seatOf()：角色/现势面——resolveSeat 口径（显席 > 钉座 > 启发式）。消费：
 *   idle 自杀装表、看板作用域、章程注入、监督门。
 *
 * 红线：禁止消费点直读 env 派遣标记；身份类消费全走本模块。
 */
import { openRegistry, registryPath, resolveSeat, type TabRecord } from "../domain/ownership.ts";
import { debugLog } from "./debug.ts";

export interface SelfTabIdentity {
	/** registry 行（唯一身份对象）。 */
	record: TabRecord;
	/** 行内身份快照（便捷取用；label 兜底由调用方决定）。 */
	label: string;
	mailbox?: string;
	originSessionId?: string;
	originCwd?: string;
	originFile?: string;
	seat?: "pm" | "worker";
	seatExplicit?: "pm" | "worker";
}

/** 行 → 身份投影（纯；所有字段消费都经它，不在消费点裸摸行）。 */
export function selfIdentityOf(record: TabRecord): SelfTabIdentity {
	return {
		record,
		label: record.label,
		mailbox: record.mailbox,
		originSessionId: record.originSessionId,
		originCwd: record.originCwd,
		originFile: record.originFile,
		seat: record.seat,
		seatExplicit: record.seatExplicit,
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
	windowId?: string;
	registryFile?: string;
}): SelfTabIdentity | null {
	const windowId = opts?.windowId;
	if (!windowId) return null;
	try {
		const rec = openRegistry(opts?.registryFile ?? registryPath()).load().find((t) => t.windowId === windowId);
		return rec ? selfIdentityOf(rec) : null;
	} catch (err) {
		debugLog("[pi-tab-orchestra self-tab]", `registry read failed: ${err instanceof Error ? err.message : String(err)}`);
		return null;
	}
}

/** 会话文件 → registry 行（sessionFile 匹配口径同 pinnedSeatOf）。 */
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
 * 出生/纪律面谓词：本进程以派遣形态出生（registry 行有 originSessionId）。
 * 纯工人与 PM 供给形态都成立——纪律面（预算提醒/违规门/监督门取 dispatched 维度/
 * snapshot dispatched 标记/error-watcher 装配）照常管理。
 * null 行（origin 席/手工窗）= false。registry 不可读按 false（保守：纪律件不装）。
 */
export function dispatchedForm(self: SelfTabIdentity | null): boolean {
	return Boolean(self?.originSessionId);
}

/**
 * 角色/现势面谓词：本会话的角色三态（origin | pm | worker）。null 行 = 无身份进程。
 * resolveSeat 口径（显席 > 钉座 > 启发式）。消费：idle 自杀装表、看板作用域、
 * 章程注入、监督门。
 *
 * 【无身份≠PM（2026-11-24 用户拍板）】null 行语义从 "origin" 改为 "worker"：
 * registry 无本会话行的进程 = 本扩展看不见的手动 pi——它不是派遣方（origin 的
 * 本义），更不该被当 PM 管束（预算闸/监督门/章程全装上=比裸 pi 还受限的怪态，
 * 实证：认领建行缺陷期用户手动窗被预算闸锁死无法干活）。无身份进程按裸 pi 语义
 * 放行：零约束、零监督、零章程；代价 = 不被看板看见、不收投递（本来就是）。
 * fail-closed 的正确位置是认领建行（落行后角色可判），不是把无行猜成 origin。
 */
export function seatOf(
	self: SelfTabIdentity | null,
	readText: (file: string) => string = () => "",
): "origin" | "pm" | "worker" {
	if (!self) return "worker";
	return resolveSeat(self.record, readText).seat;
}

/**
 * 身份行 → TabMarker 形状（面包屑优先的解析函数仍收 TabMarker 兜底入参；
 * env 标记退役后由 registry 行构造，纯适配无读取）。
 */
export function markerFromIdentity(self: SelfTabIdentity | null): TabMarkerLike | null {
	if (!self?.originSessionId) return null;
	return {
		v: 1,
		origin: {
			cwd: self.originCwd ?? "",
			sessionId: self.originSessionId,
			...(self.originFile ? { file: self.originFile } : {}),
		},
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
