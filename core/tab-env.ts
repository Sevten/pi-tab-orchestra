/**
 * tab-env — tab 通信与 tmux 约定的纯常量/类型/原语（依赖图审计上收 core，
 * 2026-11-14 分层单）：env 变量名、WindowInfo/DownlinkEnv/DownlinkEnvelope
 * 纯数据形状、下行队列写原语。零行为依赖，供 dispatch/delivery/infra 共用，
 * 消解 dispatch→delivery、domain→infra 两条上引边。
 */
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { emitEvent, shortBusId, getBlob, readEvents, type TabEvent } from "./events.ts";

/** 派遣 tab 自知标记（退役 2026-11-22，BACKLOG 3b45982：身份单账本收敛——
 *  registry 行是唯一身份对象，env 标记不再写入也不被读取；常量保留仅供
 *  隔离清扫测试环境用）。 */
export const TAB_ENV_VAR = "PI_TAB_ORCHESTRA_TAB";

/** Information tmux can tell us about a window. */
export interface WindowInfo {
	windowId: string;
	paneId: string;
	index: number;
	name: string;
	dead: boolean;
	active: boolean;
	currentCommand: string;
	currentPath: string;
}

/** per-dispatch 邮箱位置（env 标记；与 kick 同一通道位置）。 */
export const DOWNLINK_ENV_VAR = "PI_TAB_ORCHESTRA_DOWNLINK";

/** U4 seat token (DESIGN-SESSION-IDENTITY §5): the dispatcher hands the spawned
 *  tab its T-number through the same channel as the downlink env; the child's
 *  session_start rule 2 fills the (already-created, empty) row once. */
export const SEAT_ENV_VAR = "PI_TAB_ORCHESTRA_SEAT";

/** Information tmux can tell us about a window.（原 infra/tabs.ts，依赖图审计上收） */
export interface WindowInfo {
	windowId: string;
	paneId: string;
	index: number;
	name: string;
	dead: boolean;
	active: boolean;
	currentCommand: string;
	currentPath: string;
}

export interface DownlinkEnv {
	mailbox: string;
}

export function buildDownlinkEnv(mailbox: string): { env: DownlinkEnv } {
	return { env: { mailbox } };
}

export function parseDownlinkEnv(raw: string | undefined): DownlinkEnv | null {
	if (!raw) return null;
	try {
		const p = JSON.parse(raw) as DownlinkEnv;
		if (p?.mailbox) return p;
	} catch {
		// malformed: treat as absent
	}
	return null;
}

/** 下行信封（与 mailbox.ts 的 Mail 平行：按接收方会话寻址，不经 origin 邮箱）。 */
export interface DownlinkEnvelope {
	/** 文件 basename 主体（不含 `dl-` 前缀与 `.json`）。 */
	id: string;
	kind: "downlink";
	/** 接收方（tab）会话 id —— 唯一的寻址依据。 */
	targetSessionId: string;
	sender: {
		label: string;
		project: string;
		sessionId?: string;
		/** 发方扩展版本指纹（补录四十：陈旧进程可检测，进程内路径）；老信封无此字段。 */
		version?: string;
	};
	/** 消息正文（任务书含契约全文；追加任务为调用方原文）。 */
	text: string;
	/** true = 新 tab 的任务书（原样注入）；缺省/false = 追加任务（带前缀）。 */
	task?: boolean;
	at: string;
}

export function sanitizeId(id: string): string {
	return id.replace(/[^A-Za-z0-9._-]+/g, "_");
}

export function fileName(id: string): string {
	return `dl-${sanitizeId(id)}.json`;
}

export function filePath(dir: string, id: string): string {
	return join(dir, fileName(id));
}

/** 写入一封下行消息，返回完整信封（id 亦为 watcher 的取件凭证）。 */
export function writeDownlink(
	dir: string,
	mail: Omit<DownlinkEnvelope, "id" | "kind">,
	now = Date.now(),
): DownlinkEnvelope {
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const id = `dl-${shortBusId(now)}`;
	const full: DownlinkEnvelope = { ...mail, id, kind: "downlink" };
	const target = filePath(dir, id);
	try {
		writeFileSync(target, JSON.stringify(full, null, "\t"));
	} catch (err) {
		// 2026-11-20 夜真机实证（缺陷②）：写失败被吞 → 上游报「Queued」假成功，
		// 收件方邮箱无文件、死信箱亦无。写失败≠投递成功，如实透出 errno/路径。
		const e = err instanceof Error ? err : new Error(String(err));
		throw new Error(
			`downlink write failed (NOT delivered): path=${target} errno=${(e as NodeJS.ErrnoException).errno ?? "-"}: ${e.message}`,
		);
	}
	// 写后 existsSync 双保险：极端 fs 抖动下 writeFileSync 不拋但文件未落盘
	//（如 NFS/overlay 延迟、磁盘满被上层吞拋）同样视为失败。
	let stat: { size: number } | undefined;
	try {
		stat = statSync(target);
	} catch {
		/* fallthrough */
	}
	if (!stat || stat.size <= 0) {
		throw new Error(
			`downlink post-write verification failed (NOT delivered): path=${target} missing or empty after writeFileSync`,
		);
	}
	// 事件日志双写（BOARD-EVENTS-UNIFY P1）：downlink（tab 侧机器行为，写失败不致命）。
	// 派遣上下文回带单①（2026-11-25）：originSessionId = 检索锚点（任务书取件按需化，
	// 主源 = 事件流；mailbox 队列文件退为纯触发器）。
	emitEvent({
		type: "downlink",
		sessionId: mail.targetSessionId,
		tab: mail.sender.label,
		downlinkId: id,
		by: "origin",
		task: mail.task === true,
		...(mail.sender.sessionId ? { originSessionId: mail.sender.sessionId } : {}),
	}, { text: mail.text });
	return full;
}

/* ------------------------------------------------------------------ */
/* 游标认领（总线统一单②）：tab 侧从事件流按游标认领任务书              */
/* ------------------------------------------------------------------ */

/** 事件流 downlink 条目（writeDownlink 落行的 blob 还原形状）。 */
export interface DownlinkFromEvent {
	id: string;
	targetSessionId: string;
	sender: { label: string; project: string; sessionId?: string };
	text: string;
	task?: boolean;
	/** 任务书时刻（信封 at 语义等价；取事件 at）。 */
	at: string;
}

/** 单条 downlink 事件 blob 还原（读失败/损坏 → null：宁缺勿假）。 */
function downlinkFromEvent(e: TabEvent, root: string): DownlinkFromEvent | null {
	const id = e["downlinkId"];
	if (typeof id !== "string" || !id) return null;
	const sessionId = typeof e.sessionId === "string" ? e.sessionId : "";
	if (!sessionId) return null;
	const text = typeof e.bodyRef === "string" && e.bodyRef ? safeBlob(root, e.bodyRef) : "";
	if (!text.trim()) return null;
	const sender = (e["sender"] ?? {}) as { label?: string; project?: string; sessionId?: string };
	return {
		id,
		targetSessionId: sessionId,
		sender: {
			label: typeof sender.label === "string" && sender.label ? sender.label : "origin",
			project: typeof sender.project === "string" && sender.project ? sender.project : "",
			...(typeof sender.sessionId === "string" && sender.sessionId ? { sessionId: sender.sessionId } : {}),
		},
		text,
		...(e["task"] === true ? { task: true } : {}),
		at: e.at,
	};
}

function safeBlob(root: string, ref: string): string {
	try {
		return getBlob(root, ref);
	} catch {
		return "";
	}
}

/**
 * 游标认领（终态消费原语）：全 slug 扫事件流取 targetSessionId 的 downlink 事件，
 * blob 还原，cursor（downlink id 字典序 = 时间序：新格式 id 以毫秒36进制段开头）
 * 之后的返回。**不删不改**：消费确认
 * 由会话文件 pending/confirm 标记承担（downlinkAlreadyInjected 去重防双投），
 * 游标即本会话处理水位。
 */
export function claimDownlinksFromEvents(i: {
	/** 事件根目录（stateRoot/events）。 */
	eventsDir: string;
	/** 本 tab 会话 id（寻址）。 */
	sessionId: string;
	/** 已处理游标（最后认领的 downlink id；缺 = 从头扫，靠去重防双投）。 */
	cursor?: string;
}): { claims: DownlinkFromEvent[]; cursor: string } {
	if (!existsSync(i.eventsDir)) return { claims: [], cursor: i.cursor ?? "" };
	const out: DownlinkFromEvent[] = [];
	for (const d of readdirSync(i.eventsDir, { withFileTypes: true })) {
		if (!d.isDirectory() || d.name === "degraded" || d.name === "_unknown") continue;
		const root = join(i.eventsDir, d.name);
		let events: TabEvent[];
		try {
			events = readEvents(root);
		} catch {
			continue; // 单 slug 读失败：跳过（宁缺勿假）
		}
		for (const e of events) {
			if (e.type !== "downlink") continue;
			const dl = downlinkFromEvent(e, root);
			if (dl && dl.targetSessionId === i.sessionId) out.push(dl);
		}
	}
	out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const cursor = i.cursor ?? "";
	const claims = cursor ? out.filter((dl) => dl.id !== cursor && !isBeforeCursor(dl, cursor)) : out;
	const last = claims[claims.length - 1];
	return { claims, cursor: last ? last.id : cursor };
}

/** 游标裁剪判据：dl 的 id 字典序早于游标（新格式毫秒段前缀保证序 = 时间序）。 */
function isBeforeCursor(dl: DownlinkFromEvent, cursorId: string): boolean {
	return dl.id < cursorId;
}

// 状态目录沿革：原用 pi-project-switcher 名，2026-11-24 停机窗口整体迁至
// pi-tab-orchestra（A 方案无兼容层，旧名 env/路径已不识别）。
/** origin→tab 邮箱根（与 mailbox.ts 共用；覆盖走 MAILBOX_DIR_ENV_VAR）。 */
export const MAILBOX_DIR = join(
	homedir(),
	".pi",
	"agent",
	"pi-tab-orchestra",
	"mailbox",
);

export const MAILBOX_DIR_ENV_VAR = "PI_TAB_ORCHESTRA_MAILBOX";
export const MAILBOX_INTERVAL_ENV_VAR = "PI_TAB_ORCHESTRA_MAILBOX_INTERVAL_MS";

/* ------------------------------------------------------------------ */
/* Controlled physical-key exports (gate 2 scan ③ design exit)          */
/* ------------------------------------------------------------------ */

/**
 * Controlled Layer-1 escape for the physical window key. Scan ③ forbids
 * consumption code from JOINING on `.windowId`; these helpers are the ONE
 * sanctioned way to read/write the physical key of a whole row without the
 * consumer ever touching the `.windowId` property itself. They are exported
 * from this file (in the gate 2 ALLOWED set) and every call site is listed
 * in the gate 2 test rationale.
 */

/** Build a row-like object carrying a physical key (controlled write exit). */
export function rowWithPhysicalKey<T extends object>(rest: T, key: string): T & { windowId: string } {
	return { ...rest, windowId: key };
}

/** Read an event record's physical window key (controlled exit; event layer
 *  carries the key as a protocol field, consumers must not join on it raw). */
export function eventPhysicalKeyOf(e: { windowId?: unknown } | Record<string, unknown>): string | undefined {
	return typeof (e as { windowId?: unknown }).windowId === "string" ? (e as { windowId?: string }).windowId : undefined;
}

/** Extract the physical key from a tmux WindowInfo (controlled exit). */
export function windowKeyOf(w: { windowId: string }): string {
	return w.windowId;
}

/** Extract the pane id from a tmux WindowInfo (physical, adapter-shaped). */
export function paneKeyOf(w: WindowInfo): string {
	return w.paneId;
}

/** Extract the index from a tmux WindowInfo. */
export function windowIndexOf(w: WindowInfo): number {
	return w.index;
}

/** Extract the window name from a tmux WindowInfo. */
export function windowNameOf(w: WindowInfo): string {
	return w.name;
}

/** True when the window is dead (remain-on-exit shell). */
export function windowIsDead(w: WindowInfo): boolean {
	return w.dead;
}
