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
	writeSync, appendFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import os from "node:os";
import { assertNotProductionStateRoot, isTestEnv, assertDegradedNotProductionRoot } from "./test-guard.ts";
import { sanitizeLabel } from "./ui-util.ts";
import { projectOf } from "../domain/project-manifest.ts";
import { debugLog } from "./debug.ts";

export const EVENT_TYPES = [
	"spawn", "adopt", "reopen", "deliver", "read", "ack", "downlink",
	"consume", "exit", "close", "reconcile", "void", "revoke", "system",
	// 2026-11-11 审计必修 4：干预事件（steer/abort）——催办解除判据需要机械时点，
	// 只靠「欠账清零/退场」会漏掉「人已经干预了但欠账还在」的情形。
	"intervene",
	// 2026-11-11 单 1 必修 6：唤醒被抑制（reason=budget|kind）——「到了但没醒」可归因。
	"wake-suppressed",
	// 2026-11-12 单 10（P0）：空闲唤醒门禁留痕（anchored/no-change/revision-not-bumped/
	// gate-error/send-error）——「为什么不推」逐 tick 可归因（同 reason 节流，不刷屏）。
	"wake-gate",
	// 2026-11-12 紧急唤醒通道：tab 侧封闭理由码唤醒（唯一允许直接唤醒的 tab 通道），
	// 「tab 看见世界出事」留痕 + 事后复盘账本（节流/每日上限在 tab 侧机械判定）。
	"urgent-wake",
	// 2026-11-15 P1 1.2：路由边（DESIGN-STEWARDS §3）——源/经/达，机械落账，台账块（1.5）数据源。
	"route",
	// tab-id 单（2026-11-30，TAB-IDENTITY §一）：发号留痕（spawn/adopt/惰性发号 +
	// counter 缺失起步 A3 留痕）。
	"tab-id",
	// origin-retire 单（2026-12-02）：无 PM 在位项目的投递 dead-letter 留痕
	//（fail-closed 诚实降级可归因——「为什么不投」逐笔可查）。
	"no-active-pm",
	// U3 obligation events (DESIGN-DELIVERY-LOOP §3): ready is written
	// unconditionally at every turn end, acked by tab_ack; pending = ready -
	// acked by turnId, queried through domain/obligations.ts (one read point).
	"report-ready",
	"report-acked",
	// F4 dead-row release (2026-12-11 user decision): the tick releases a row whose
	// session is dead and whose window is gone; one event per released row with a
	// reason. The row's windowId is never used to act on any window.
	"tab-released",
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

/** fsync 窗口（毫秒）：默认 1000；0 = 事件写路径完全不做 fsync（测试/低耐久场景）。 */
const FSYNC_MS_DEFAULT = 1000;

/** fsync 全局开关：env 显式置 0（或 "off"）时，事件流与 blob 写都不 fsync。
 *  背景（T7930 merge-hang 排查）：本机 ext4 高负载下单次 fsync 可达 2-4s，
 *  写线程上的同步 fsync 会把 session_start 与事件驱动测试拖住——npm test
 *  已默认置 0（测试不欠磁盘耐久性债）；生产不受影响。 */
export function fsyncEnabled(): boolean {
	const raw = process.env["PI_PPS_EVENTS_FSYNC_MS"];
	if (raw === undefined) return FSYNC_MS_DEFAULT > 0;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0;
}

/** 无法解析项目来源的事件落这里（显式可见，不再混进 cwd 同名 slug）。 */
export const UNKNOWN_PROJECT_SLUG = "_unknown";

/** 事件写入失败的可观测面（固定根，不做 cwd/env 推断）。 */
export const DEGRADED_DIR_NAME = "degraded";
export const DEGRADED_FILE_NAME = "emit-failures.jsonl";

/** 固定状态根：只认显式环境变量，不靠 cwd 推断（降级记录必须落在这里）。 */
export function fixedStateRoot(): string {
	// The "~" fallback previously created a RELATIVE ~/.pi/... directory in the
	// cwd whenever HOME was unset mid-test (fixture restore races) — the stray
	// `~/` directory leak. A missing HOME resolves through homedir() or, when
	// that fails too, is refused (never a relative path write).
	if (process.env["PI_TAB_ORCHESTRA_STATE_ROOT"]) return process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	const home = process.env["HOME"] || os.homedir();
	if (!home || !isAbsolute(home)) {
		throw new Error(`[events] no absolute HOME available; refusing to resolve the state root relatively (set PI_TAB_ORCHESTRA_STATE_ROOT)`);
	}
	return join(home, ".pi/agent/pi-tab-orchestra");
}

/**
 * 项目标识 → 事件 slug（manifest 腿 2，events.ts:680 病灶收口）：项目路径先经
 * 声明解析——projectOf 命中取枢纽根尾段（code/ 工人事件落枢纽域名，不再共用
 * 「code」）；无声明回落现状 basename（老枢纽不迁，行为等价）。裸 slug 原样清洗。
 */
export function projectSlug(project: string): string {
	const declared = projectOf(project);
	const basis = declared ?? project;
	const trimmed = basis.replace(/[\\/]+$/, "");
	const last = trimmed.split(/[\\/]/).filter(Boolean).pop() ?? trimmed;
	return sanitizeLabel(last);
}

/**
 * 按 tab label 从注册表（stateRoot/tabs.json）解析项目——显式查表，不猜 cwd。
 * 这是「上行事件显式携带 project」在缺省时的机械兜底。
 */
export function projectForTab(label: string | undefined, stateRoot = fixedStateRoot()): string | undefined {
	if (!label) return undefined;
	try {
		const raw = readFileSync(join(stateRoot, "tabs.json"), "utf8");
		const parsed = JSON.parse(raw) as { tabs?: Array<{ label?: string; project?: string }> };
		const list = Array.isArray(parsed?.tabs) ? parsed.tabs : [];
		const hit = list.find((t) => t && t.label === label && typeof t.project === "string" && t.project);
		return hit?.project ?? undefined;
	} catch {
		return undefined; // 注册表不可读：交给上层回退，不抛
	}
}

/**
 * 事件根。project 为显式来源（调用方传入的事件 project / 注册表解析结果）；
 * stateRoot 缺省 = 固定状态根。env/cwd 只作兼容回退（emitEvent 里已降为末选）。
 */
export function resolveEventsRoot(project?: string, stateRoot?: string): string {
	const root = stateRoot ?? fixedStateRoot();
	const slug = project
		? projectSlug(project)
		: sanitizeLabel(process.env["PI_PPS_EVENTS_PROJECT"] ?? projectNameFromCwd());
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
		if (fsyncEnabled()) fsyncSync(fd);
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
	if (!fsyncEnabled()) return;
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

/* ------------------------------------------------------------------ */
/* 短总线 id（通信总线统一单 2026-11-26：任务书/回执 id 收短）            */
/* ------------------------------------------------------------------ */

/**
 * 总线短 id：`<毫秒36进制>-<randomBytes(4) hex>`（~15 字符，≤20）。
 * 旧格式（mailbox 时代 `<originSessionId>-<毫秒>-<hex>`）三段冗余：originSessionId
 * 信封/事件字段已有，id 内嵌只是文件名分组习惯——总线统一后消失（终态一步到位，
 * 旧格式无兼容代码；历史 mailbox 数据不迁移不读取）。
 * 保序：36 进制毫秒段作前缀，字典序 = 时间序（游标按 id 排序安全）。
 */
export function shortBusId(now = Date.now()): string {
	// 同毫秒保序（revoke.test 队列序 flake 根治，2026-12-01）：毫秒段前缀相同后字典序
	// 落在随机 hex 上，同毫秒写入的队列序由随机数裁决 → 顺序偶发翻转。改用进程内
	// 递增序号作同毫秒仲裁段：字典序严格 = 写入序（跨进程仍由毫秒段主导，序号不跨进程）。
	if (now === lastBusIdMs) {
		lastBusIdSeq += 1;
	} else {
		lastBusIdMs = now;
		lastBusIdSeq = 0;
	}
	return `${now.toString(36)}-${lastBusIdSeq.toString(36).padStart(2, "0")}${randomBytes(2).toString("hex")}`;
}
let lastBusIdMs = -1;
let lastBusIdSeq = 0;

/** 短 id 首段毫秒解码（36 进制；非 [0-9a-z]+ 形状或非法数值 → null）。 */
export function decodeBusIdMs(id: string): number | null {
	const ms = id.split("-")[0] ?? "";
	if (!/^[0-9a-z]+$/.test(ms)) return null;
	const n = Number.parseInt(ms, 36);
	return Number.isFinite(n) && n > 0 ? n : null;
}

/* ------------------------------------------------------------------ */
/* deliver 事件写侧原语（总线统一单①：上行直写事件，正文外置 blob）      */
/* ------------------------------------------------------------------ */

/** deliver 事件载荷（信封 delivery 段同构；inReplyTo 回执关联）。 */
export interface DeliverEventInput {
	kind: string;
	text: string;
	unclassified?: boolean;
	tabSessionId: string;
	tabLabel: string;
	tabProject: string;
	/** 正文所在轮次。 */
	turn?: number;
	/** 回执关联的 downlink id（派遣上下文回带单②）。 */
	inReplyTo?: string;
	/** 件三（board-ledger-unify）：真人输入驱动的回合 → 投递 manual，计数面排除。 */
	manual?: boolean;
	/** 机械摘要（正文首非空行 ≤40 字，零 LLM）。 */
	summary?: string;
	/** tab 侧机械取的 git 证据（commit head）。 */
	commit?: string;
	/** settle 时刻（ISO）。 */
	settledAt?: string;
	/** 投递 id（交付面锚点；缺省 = 本事件 id）。 */
	deliveryId?: string;
	/** 事件时间（ISO；缺省现在）。 */
	at?: string;
}

/**
 * 直写一条 deliver 事件（总线终态的写侧原语）：正文外置 blob，事件带
 * kind/summary/commit/inReplyTo/settledAt 等投影所需全部字段——读侧
 * （taskbook/提醒行/处置台账/看板）从此不再依赖 mailbox 信封文件。
 * 返回事件 id；写失败按 emitEvent 口径降级（不抛）。
 */
export function emitDeliverEvent(i: DeliverEventInput, opts: { stateRoot?: string } = {}): string {
	emitEvent(
		{
			type: "deliver",
			tab: i.tabLabel,
			...(i.tabSessionId ? { sessionId: i.tabSessionId } : {}),
			by: "tab",
			...(i.deliveryId ? { deliveryId: i.deliveryId } : {}),
			kind: i.kind,
			...(i.unclassified ? { unclassified: true } : {}),
			...(i.inReplyTo ? { inReplyTo: i.inReplyTo } : {}),
			...(i.summary ? { summary: i.summary } : {}),
			...(i.commit ? { commit: i.commit } : {}),
			...(i.settledAt ? { settledAt: i.settledAt } : {}),
			...(i.at ? { at: i.at } : {}),
		},
		{ text: i.text, ...(opts.stateRoot ? { stateRoot: opts.stateRoot } : {}) },
	);
	return i.deliveryId ?? "";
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
/* 免责发射：双写挂钩点统一入口——事件写失败绝不影响主流程，但绝不静默     */
/* ------------------------------------------------------------------ */

/** 一次事件写入失败的证据（固定根持久化 + 进程内环形缓冲，供看板展示）。 */
export interface EmitFailureRecord {
	at: string;
	reason: string;
	eventType: string;
	tab?: string;
	sessionId?: string;
	deliveryId?: string;
	targetSlug: string;
	targetRoot: string;
	source: "explicit" | "registry" | "env" | "cwd" | "unknown";
}

const MAX_RECENT_FAILURES = 50;
const recentFailures: EmitFailureRecord[] = [];

/** 降级记录文件（固定根 = stateRoot，不参与事件投影）。 */
export function degradedLedgerPath(stateRoot = fixedStateRoot()): string {
	return join(stateRoot, DEGRADED_DIR_NAME, DEGRADED_FILE_NAME);
}

/** 进程内最近的写入失败（跨进程的看 `readEmitFailures`）。 */
export function recentEmitFailures(): readonly EmitFailureRecord[] {
	return recentFailures;
}

/** 读取降级文件里的失败记录（跨进程；坏行跳过，尾部不完整行丢弃）。 */
export function readEmitFailures(stateRoot = fixedStateRoot(), limit = 50): EmitFailureRecord[] {
	try {
		const raw = readFileSync(degradedLedgerPath(stateRoot), "utf8");
		const out: EmitFailureRecord[] = [];
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			try {
				out.push(JSON.parse(line) as EmitFailureRecord);
			} catch {
				/* 崩溃遗留的不完整尾行：丢 */
			}
		}
		return out.slice(-limit);
	} catch {
		return [];
	}
}

/**
 * 记一次事件写入失败：固定根持久化（跨进程可查）+ 进程内缓冲 + debug 输出。
 * 固定根写不进去时只剩 debug（PI_PPS_DEBUG=1 可见），绝不静默。
 */
export function recordEmitFailure(rec: EmitFailureRecord, stateRoot = fixedStateRoot()): void {
	recentFailures.push(rec);
	if (recentFailures.length > MAX_RECENT_FAILURES) recentFailures.shift();
	debugLog(
		"[events]",
		`emitEvent failed: type=${rec.eventType} tab=${rec.tab ?? "-"} slug=${rec.targetSlug} reason=${rec.reason}`,
	);
	const dir = join(stateRoot, DEGRADED_DIR_NAME);
	assertDegradedNotProductionRoot(dir); // test guard armed + production root -> throw (no silent degraded write into production)
	try {
		mkdirSync(dir, { recursive: true });
		// 记录本身就是一条 system/degraded 事件（固定根，不进事件投影）
		appendFileSync(
			join(dir, DEGRADED_FILE_NAME),
			JSON.stringify({ v: 1, type: "system", subtype: "degraded", ...rec }) + "\n",
		);
	} catch (err) {
		const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
		debugLog("[events]", `degraded-write failed too: ${msg} (target=${degradedLedgerPath(stateRoot)})`);
	}
}

function errText(err: unknown): string {
	return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

export interface EmitOptions extends AppendOptions {
	/** 显式事件来源项目（路径或名字）；优先于事件体内的 project。 */
	project?: string;
}

/**
 * 直接写入一条 deliver 事件（总线统一单①，2026-11-26）：正文外置 blob，
 * 投影所需字段（kind/summary/commit/inReplyTo/settledAt）全随事件——读侧
 *（提醒行/taskbook/处置台账）不再依赖 mailbox 信封文件。由 tab 侧
 * deliverOnSettle 双写（迁移期），终态信封退役后为唯一写点。
 * deliveryId = delivery 邮件 id（与下行/事件对账同源；迁移期两写同 id）。
 */
export function writeDeliverEvent(i: {
	deliveryId: string;
	tabLabel: string;
	tabSessionId: string;
	tabProject?: string;
	/** 派遣归属会话 id（假唤醒修复单 C，2026-11-28）：deliver 事件的契约血缘标记——
	 *  fold 层据此识别行 origin，指纹层据此豁免本会话对血缘行的处置贡献。缺省不带
	 *  （旧调用方兼容，血缘回退 spawn 行值）。 */
	originSessionId?: string;
	/** 件三（board-ledger-unify）：真人输入驱动的回合 → 投递 manual，计数面排除。 */
	manual?: boolean;
	kind: string;
	unclassified?: boolean;
	summary: string;
	text: string;
	turn?: number;
	commit?: string | null;
	inReplyTo?: string;
	settledAt: string;
	stateRoot?: string;
}): void {
	emitEvent(
		{
			type: "deliver",
			tab: i.tabLabel,
			...(i.tabSessionId ? { sessionId: i.tabSessionId } : {}),
			...(i.tabProject ? { project: i.tabProject } : {}),
			...(i.originSessionId ? { originSessionId: i.originSessionId } : {}),
			by: "tab",
			deliveryId: i.deliveryId,
			kind: i.kind,
			...(i.unclassified ? { unclassified: true } : {}),
			...(i.turn != null ? { turn: i.turn } : {}),
			...(i.inReplyTo ? { inReplyTo: i.inReplyTo } : {}),
			...(i.manual ? { manual: true } : {}),
			summary: i.summary,
			...(i.commit ? { commit: i.commit } : {}),
			settledAt: i.settledAt,
		},
		{ text: i.text, ...(i.stateRoot ? { stateRoot: i.stateRoot } : {}) },
	);
}

/* ------------------------------------------------------------------ */
/* 免责发射：双写挂载点统一入口——事件写失败绝不影响主流程，但绝不静默   */
/* ------------------------------------------------------------------ */


/**
 * fire-and-forget 发射：任何写失败都不影响主流程，但**必须可观测**——
 * 固定根降级记录 + debug + 看板对账三面可见（单 1 必修 1）。
 *
 * 根/来源解析顺序（单 1 必修 2：显式优先，cwd/env 降为末选）：
 *   stateRoot: opts.stateRoot → 固定状态根
 *   project:   ev.project → opts.project → 注册表(tab→project) → PI_PPS_EVENTS_PROJECT → cwd 末段
 */
export function emitEvent(ev: Omit<TabEvent, "v" | "id" | "at"> & Partial<Pick<TabEvent, "at">>, opts: EmitOptions = {}): void {
	const stateRoot = opts.stateRoot ?? fixedStateRoot();
	const evProject = typeof ev.project === "string" && ev.project ? (ev.project as string) : undefined;
	const declared: string | undefined = evProject ?? opts.project ?? undefined;
	const evDelivery: string | undefined = typeof ev["deliveryId"] === "string" ? (ev["deliveryId"] as string) : undefined;
	const evTab: string | undefined = typeof ev.tab === "string" ? ev.tab : undefined;
	const evSession: string | undefined = typeof ev.sessionId === "string" ? ev.sessionId : undefined;
	const fromRegistry = declared ? undefined : projectForTab(evTab, stateRoot);
	const fromEnv = declared || fromRegistry ? undefined : process.env["PI_PPS_EVENTS_PROJECT"];
	const source: EmitFailureRecord["source"] = declared
		? "explicit"
		: fromRegistry
			? "registry"
			: fromEnv
				? "env"
				: evTab
					? "unknown"
					: "cwd";
	const project = declared ?? fromRegistry ?? fromEnv;
	const root = project ? join(stateRoot, "events", projectSlug(project)) : resolveEventsRoot(undefined, stateRoot);
	const slug = root.split("/").pop() ?? UNKNOWN_PROJECT_SLUG;
	const enriched: typeof ev = project ? { ...ev, project: projectSlug(project) } : ev;
	try {
		appendEvent(root, enriched, { ...opts, stateRoot });
	} catch (err) {
		try {
			recordEmitFailure(
				{
					at: new Date().toISOString(),
					reason: errText(err),
					eventType: String(ev.type),
					...(evTab ? { tab: evTab } : {}),
					...(evSession ? { sessionId: evSession } : {}),
					...(evDelivery ? { deliveryId: evDelivery } : {}),
					targetSlug: slug,
					targetRoot: root,
					source,
				},
				stateRoot,
			);
		} catch (guardErr) {
			if (isTestEnv()) throw guardErr; // 测试隔离违规必须炸出来
			debugLog("[events]", `degraded-record path failed: ${errText(guardErr)}`);
		}
	}
}
