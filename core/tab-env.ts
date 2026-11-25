/**
 * tab-env — tab 通信与 tmux 约定的纯常量/类型/原语（依赖图审计上收 core，
 * 2026-11-14 分层单）：env 变量名、WindowInfo/DownlinkEnv/DownlinkEnvelope
 * 纯数据形状、下行队列写原语。零行为依赖，供 dispatch/delivery/infra 共用，
 * 消解 dispatch→delivery、domain→infra 两条上引边。
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { emitEvent } from "./events.ts";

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
	const id = `${sanitizeId(mail.targetSessionId)}-${now}-${randomBytes(4).toString("hex")}`;
	const full: DownlinkEnvelope = { ...mail, id, kind: "downlink" };
	const target = filePath(dir, id);
	try {
		writeFileSync(target, JSON.stringify(full, null, "\t"));
	} catch (err) {
		// 2026-11-20 夜真机实证（缺陷②）：写失败被吞 → 上游报「Queued」假成功，
		// 收件席邮箱无文件、死信箱亦无。写失败≠投递成功，如实透出 errno/路径。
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
