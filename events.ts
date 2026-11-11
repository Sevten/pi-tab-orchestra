/**
 * events.ts — 统一事件日志写侧（BOARD-EVENTS-UNIFY.md §12 P1）
 *
 * 单一事实来源：append-only events.jsonl，一行一个 JSON 事件；正文外置为
 * sha256 内容寻址 blob。与现有 registry/ledger/mailbox 双写（对照期）。
 *
 * 并发：全同步写入天然进程内串行（mutex 语义）；跨进程互斥用 O_EXCL lockfile
 * + 陈旧锁/死进程接管（无原生 flock 依赖，语义等价，见回报偏差）。
 * fsync：默认批量每秒一次（PI_PPS_EVENTS_FSYNC_MS 可配），崩溃最多丢一个窗口。
 * 崩溃恢复：写入前截断不完整尾行；读侧丢弃未完成尾行。
 */
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
	readSync, fstatSync, renameSync, statSync, truncateSync, unlinkSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { assertNotProductionStateRoot } from "./test-guard.ts";
import { sanitizeLabel } from "./tabs.ts";

export const EVENT_TYPES = [
	"spawn", "adopt", "reopen", "deliver", "read", "ack", "note", "downlink",
	"consume", "exit", "close", "reconcile", "void", "system",
	// 2026-11-11 审计必修 4：干预事件（steer/abort）——催办解除判据需要机械时点，
	// 只靠「欠账清零/退场」会漏掉「人已经干预了但欠账还在」的情形。
	"intervene",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** 一条事件：固定头字段 + 任意载荷；正文外置时只有 bodyRef/len。 */
export interface TabEvent {
	v: 1;
	id: string;
	at: string;
	type: EventType;
	/** tab 展示标签（缺 = 系统级事件）。 */
	tab?: string;
	/** tab 主键 sessionId（缺 = 系统级）。 */
	sessionId?: string;
	/** 事件来源项目 slug（缺 = 写入进程所在项目）。 */
	project?: string;
	by?: string;
	/** 正文外置引用（sha256）。 */
	bodyRef?: string;
	len?: number;
	/** 其余载荷字段自由放置（deliver/ack/downlink/... 各自带语义字段）。 */
	[k: string]: unknown;
}

const FSYNC_MS_DEFAULT = 1000;

export function resolveEventsRoot(project?: string, stateRoot?: string): string {
	const root = stateRoot ?? (process.env["PI_PROJECT_SWITCHER_STATE_ROOT"] || join(process.env["HOME"] || "~", ".pi/agent/pi-project-switcher"));
	const slug = sanitizeLabel(project ?? process.env["PI_PPS_EVENTS_PROJECT"] ?? projectNameFromCwd());
	return join(root, "events", slug);
}

function projectNameFromCwd(): string {
	return process.cwd().split("/").filter(Boolean).pop() ?? "default";
}

/* ------------------------------------------------------------------ */
/* blob：正文外置（sha256 内容寻址，去重）                              */
/* ------------------------------------------------------------------ */

export function putBlob(root: string, text: string): { bodyRef: string; len: number } {
	const bodyRef = createHash("sha256").update(text, "utf8").digest("hex");
	const dir = join(root, "blobs");
	mkdirSync(dir, { recursive: true });
	const p = join(dir, bodyRef);
	if (!existsSync(p)) atomicWrite(p, text);
	return { bodyRef, len: Buffer.byteLength(text, "utf8") };
}

export function getBlob(root: string, bodyRef: string): string {
	return readFileSync(join(root, "blobs", bodyRef), "utf8");
}

/** 原子整文写入：tmp + rename；目标已存在（同内容去重竞争）则丢弃本副本。 */
function atomicWrite(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const fd = openSync(tmp, "wx");
	try {
		writeSync(fd, text, 0, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	try {
		if (existsSync(path)) unlinkSync(tmp);
		else renameSync(tmp, path);
	} catch (e) {
		try {
			unlinkSync(tmp);
		} catch {
			/* 已被 rename 走 */
		}
		throw e;
	}
}

/* ------------------------------------------------------------------ */
/* 跨进程互斥：O_EXCL lockfile + 陈旧锁/死进程接管（无原生 flock 依赖） */
/* ------------------------------------------------------------------ */

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 15_000;

export function acquireLock(root: string): void {
	const lockPath = join(root, "write.lock");
	mkdirSync(root, { recursive: true });
	const start = Date.now();
	for (;;) {
		try {
			const fd = openSync(lockPath, "wx");
			writeSync(fd, `${process.pid} ${Date.now()}\n`, 0, "utf8");
			closeSync(fd);
			return;
		} catch (e: unknown) {
			const code = (e as { code?: string }).code;
			if (code !== "EEXIST") throw e;
			let tookOver = false;
			try {
				const st = statSync(lockPath);
				let stale = Date.now() - st.mtimeMs > LOCK_STALE_MS;
				if (!stale) {
					const holder = parseInt(readFileSync(lockPath, "utf8").split(" ")[0] ?? "", 10);
					if (Number.isFinite(holder) && holder !== process.pid) {
						try {
							process.kill(holder, 0);
						} catch {
							stale = true; // 持有进程已死
						}
					}
				}
				if (stale) {
					unlinkSync(lockPath);
					tookOver = true;
				}
			} catch {
				/* 锁刚被释放/被别人接管：继续抢 */
			}
			if (!tookOver && Date.now() - start > LOCK_TIMEOUT_MS) {
				throw new Error(`events: lock timeout ${lockPath}`);
			}
			busyWait(5);
		}
	}
}

export function releaseLock(root: string): void {
	try {
		unlinkSync(join(root, "write.lock"));
	} catch {
		/* 已被接管者删除 */
	}
}

function busyWait(ms: number): void {
	const t = Date.now();
	while (Date.now() - t < ms) {
		/* spin：锁窗口极短 */
	}
}

/* ------------------------------------------------------------------ */
/* fsync 批量调度（默认每秒一次）                                       */
/* ------------------------------------------------------------------ */

const lastFsync = new Map<string, number>();
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleFsync(root: string, fd: number): void {
	const ms = Number(process.env["PI_PPS_EVENTS_FSYNC_MS"] ?? FSYNC_MS_DEFAULT);
	const now = Date.now();
	const last = lastFsync.get(root) ?? 0;
	const wait = last + ms - now;
	const doFsync = () => {
		lastFsync.set(root, Date.now());
		try {
			fsyncSync(fd);
		} catch {
			/* fsync 失败不致命：行已入 page cache */
		}
	};
	if (wait <= 0) return doFsync();
	if (pendingTimers.has(root)) return;
	const t = setTimeout(doFsync, wait);
	t.unref?.();
	pendingTimers.set(root, t);
}

/* ------------------------------------------------------------------ */
/* 崩溃恢复：截断不完整尾行                                             */
/* ------------------------------------------------------------------ */

/** 最后一字节非 \n 即半行：截断到最后一个完整行末。 */
export function truncateIncompleteTail(file: string): void {
	if (!existsSync(file)) return;
	const size = statSync(file).size;
	if (size === 0) return;
	const fd = openSync(file, "r");
	let lastNewline = -1;
	try {
		const tailLen = Math.min(64 * 1024, size);
		const buf = Buffer.alloc(tailLen);
		readSync(fd, buf, 0, tailLen, size - tailLen);
		for (let i = tailLen - 1; i >= 0; i--) {
			if (buf[i] === 0x0a) {
				lastNewline = size - tailLen + i;
				break;
			}
		}
	} finally {
		closeSync(fd);
	}
	const keep = lastNewline + 1; // 无换行 → 0（整文件皆半行）
	if (keep !== size) truncateSync(file, keep);
}

/* ------------------------------------------------------------------ */
/* 追加写入                                                             */
/* ------------------------------------------------------------------ */

let idSeq = 1;
export function newEventId(): string {
	return `${Date.now().toString(36)}-${(idSeq++).toString(36)}-${randomBytes(3).toString("hex")}`;
}

export interface AppendOptions {
	/** 正文外置：text 存 blob，事件只带 bodyRef/len。 */
	text?: string;
	stateRoot?: string;
}

/**
 * 同步追加一条事件（进程内天然串行 + 跨进程 lockfile），返回落盘后的事件。
 * text 非空时正文外置 blob。
 */
export function appendEvent(root: string, ev: Omit<TabEvent, "v" | "id" | "at"> & Partial<Pick<TabEvent, "at">>, opts: AppendOptions = {}): TabEvent {
	assertNotProductionStateRoot(root);
	mkdirSync(root, { recursive: true });
	const file = join(root, "events.jsonl");
	let body: { bodyRef?: string; len?: number } = {};
	if (opts.text != null) body = putBlob(root, opts.text);
	const event = {
		v: 1 as const,
		id: newEventId(),
		at: ev.at ?? new Date().toISOString(),
		...ev,
		...(body.bodyRef ? body : {}),
	} as TabEvent;
	acquireLock(root);
	try {
		truncateIncompleteTail(file);
		const fd = openSync(file, "a");
		try {
			writeSync(fd, JSON.stringify(event) + "\n", 0, "utf8");
			scheduleFsync(root, fd);
		} finally {
			closeSync(fd);
		}
	} finally {
		releaseLock(root);
	}
	return event;
}

/* ------------------------------------------------------------------ */
/* 读取与重放                                                           */
/* ------------------------------------------------------------------ */

/** 读全量事件：丢弃未完成尾行与不可解析行（读不加锁）。 */
export function readEvents(root: string): TabEvent[] {
	const file = join(root, "events.jsonl");
	if (!existsSync(file)) return [];
	const raw = readFileSync(file, "utf8");
	const lines = raw.split("\n");
	if (!raw.endsWith("\n")) lines.pop(); // 残行丢弃
	const out: TabEvent[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as TabEvent);
		} catch {
			/* 坏行跳过（正常写路径不应出现） */
		}
	}
	return out;
}

export interface TabFoldState {
	tab?: string;
	sessionId?: string;
	phase: "running" | "exited" | "closed";
	lastDeliverId?: string;
	lastDeliverKind?: string;
	lastAckDisposition?: string;
	note?: string;
	deliverCount: number;
	ackCount: number;
	downlinkCount: number;
	consumeCount: number;
}

/** 重放 fold：事件流 → 每 tab 状态（P2 投影的种子实现，供对照与测试）。 */
export function foldEvents(events: TabEvent[]): Map<string, TabFoldState> {
	const folds = new Map<string, TabFoldState>();
	const keyOf = (e: TabEvent) => e.sessionId ?? e.tab ?? "_";
	const ensure = (e: TabEvent): TabFoldState => {
		const k = keyOf(e);
		let f = folds.get(k);
		if (!f) {
			f = { tab: e.tab, sessionId: e.sessionId, phase: "running", deliverCount: 0, ackCount: 0, downlinkCount: 0, consumeCount: 0 };
			folds.set(k, f);
		}
		return f;
	};
	for (const e of events) {
		const f = ensure(e);
		switch (e.type) {
			case "exit":
				f.phase = "exited";
				break;
			case "close":
				f.phase = "closed";
				break;
			case "deliver":
				f.deliverCount++;
				f.lastDeliverId = (e["deliveryId"] as string) ?? e.id;
				f.lastDeliverKind = (e["kind"] as string) ?? "结论";
				break;
			case "ack":
				f.ackCount++;
				f.lastAckDisposition = e["disposition"] as string;
				break;
			case "note":
				f.note = e["text"] as string;
				break;
			case "downlink":
				f.downlinkCount++;
				break;
			case "consume":
				f.consumeCount++;
				break;
			default:
				break; // spawn/adopt/reopen/reconcile/void/system：phase 已初始化 running
		}
	}
	return folds;
}

/* ------------------------------------------------------------------ */
/* 免责发射：双写挂钩点统一入口——事件写失败绝不影响主流程                 */
/* ------------------------------------------------------------------ */

/** fire-and-forget：吞掉一切异常（对照期事件日志是辅助存储）。 */
export function emitEvent(ev: Omit<TabEvent, "v" | "id" | "at"> & Partial<Pick<TabEvent, "at">>, opts: AppendOptions = {}): void {
	try {
		appendEvent(resolveEventsRoot(opts.stateRoot ? undefined : (ev.project as string | undefined), opts.stateRoot), ev, opts);
	} catch {
		/* 事件日志写不进不致命 */
	}
}
