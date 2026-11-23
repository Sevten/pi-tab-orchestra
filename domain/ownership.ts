/**
 * Tab ownership registry (DESIGN-v2.md §6).
 *
 * tmux is the source of truth for liveness; this registry is bookkeeping:
 * which windows we spawned, and which session file each holds. One session
 * file may be held by at most one live tab — two pi processes writing the
 * same file is the one hard corruption risk of multi-process tabs.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync as readFd, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WindowInfo } from "../core/tab-env.ts";

export interface TabRecord {
	windowId: string;
	/** Display label at spawn time (user may have renamed the window since). */
	label: string;
	/** Project directory the tab works in. */
	project: string;
	/** Session file the tab opened, if any. */
	sessionFile?: string;
	/** True when the tab was opened by the user (manual), not dispatched. */
	manual?: boolean;
	/** Session id of the dispatching origin, for report routing. */
	originSessionId?: string;
	/** 护栏 20：同仓并发时的显式 branch/worktree 隔离声明（可选，向后兼容）。 */
	branch?: string;
	/** 持有释放（护栏 20 相位修正 2026-11-08）：回执（return_project）或自退
	 *  （tombstone）到达即置——存活但已交付的 tab 不再阻挡同仓新派遣。 */
	releasedAt?: string;
	/** P10 /attach 纳管（2026-11-08）：用户显式授权控制的手开窗口。只建立
	 *  控制关系（steer/abort/history），不改变 ownership 语义（无 originSessionId）。
	 *  补录四十七（2026-11-18 默认全纳管）后：新窗由扩展自动认领（type=auto-adopted），
	 *  /attach 退化为「对被 /detach 的窗重新纳管」的显式开关；老 attached 记录照常可读。 */
	type?: "attached" | "auto-adopted";
	/** attached / auto-adopted 记录的会话 id（认窗探测所得；sessionFile 尽力定位，
	 *  可能缺——认不到就留空，不伪造）。steer/abort 的 ctl socket 路径由此派生，
	 *  不依赖 sessionFile。 */
	sessionId?: string;
	createdAt: string;
	/** 席位标记（SEAT-SINGLE-PM 拍板①③，2026-11-16）：pm=项目管家席位
	 *  （route 自动供给等无任务书供给）；worker=任务工人（带任务书派遣）。
	 *  向后兼容硬约束：老记录无此字段 → 视为普通会话，读路径不得报错。 */
	seat?: "pm" | "worker";
	/** 显式席（席位修复单③，2026-11-18）：/seat 命令写入，last-write-wins，
	 *  优先级高于钉座 seat。undefined = 无显式覆盖（clear 后即此态）。 */
	seatExplicit?: "pm" | "worker";
	/** tab 身份单账本（BACKLOG 3b45982，2026-11-22 用户拍板「不做兼容层」）：
	 *  本 tab 的邮箱目录。不可由 originSessionId 确定性推导（deps.mailboxDir 可注入），
	 *  故为行字段；dispatch 在 spawn 后写行时补齐。 */
	mailbox?: string;
	/** 派遣 origin 的 cwd（enter 面包屑重建用；env 标记退役后 tab 侧唯一来源）。 */
	originCwd?: string;
	/** 派遣 origin 的会话文件路径（可选）。 */
	originFile?: string;
}

// 沿革注（2026-11-23 项目改名）：pi-project-switcher → pi-tab-orchestra。状态目录与
// env 前缀保留旧名——跨进程契约，改了要停机迁移（见 docs/BACKLOG.md「状态目录迁移」条）。
const REGISTRY_PATH = join(
	homedir(),
	".pi",
	"agent",
	"pi-project-switcher",
	"tabs.json",
);

/**
 * 台账路径：默认生产路径；`PI_PROJECT_SWITCHER_REGISTRY` 可覆盖（测试隔离用——
 * 与 STATE_ROOT 同思路：测试绝不写真实 tabs.json）。
 */
export function registryPath(): string {
	const override = process.env["PI_PROJECT_SWITCHER_REGISTRY"];
	return override ? override : REGISTRY_PATH;
}

/* ------------------------------------------------------------------ */
/* Load / save (atomic)                                                */
/* ------------------------------------------------------------------ */

function loadFrom(path: string): TabRecord[] {
	try {
		if (!existsSync(path)) return [];
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { tabs?: TabRecord[] };
		return Array.isArray(parsed.tabs) ? parsed.tabs.filter((t) => t && typeof t.windowId === "string") : [];
	} catch {
		return []; // corrupt file: start fresh rather than block tab features
	}
}

function saveTo(path: string, tabs: TabRecord[]): void {
	const dir = join(path, "..");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify({ tabs }, null, "\t"));
	renameSync(tmp, path);
}

/* ------------------------------------------------------------------ */
/* 跨进程锁（自动认领的幂等基础，补录四十七）                          */
/* ------------------------------------------------------------------ */

/**
 * 读-改-写临界区：O_EXCL lockfile + 陈旧锁接管（与 core/events.ts 同一套
 * 语义，不发明新锁）。**只给「进程内不天然串行」的写路径用**（upsert/remove
 * 在事件循环里天然串行，保持原样不动）；自动认领是并发写者的典型场景：
 * 同一拍里多个 pi 进程各自 tick，都看到「窗口未纳管」→ 必须有一个赢家。
 */
export const REGISTRY_LOCK_STALE_MS = 10_000;

/** 进程内重入深度（同进程同路径嵌套调用直接放行：锁保护的是跨进程互斥，
 *  进程内本就串行；不认出来会自锁——单测实证踩过）。 */
const lockDepth = new Map<string, number>();

export function withRegistryLock<T>(path: string, fn: () => T): T {
	const depth = lockDepth.get(path) ?? 0;
	if (depth > 0) {
		lockDepth.set(path, depth + 1);
		try {
			return fn();
		} finally {
			lockDepth.set(path, depth);
		}
	}
	const lock = `${path}.lock`;
	const deadline = Date.now() + 2000;
	let fd: number | undefined;
	while (fd === undefined) {
		try {
			fd = openSync(lock, "wx");
			// 写持有者 pid，供陈旧锁判定/诊断
			try {
				writeSync(fd, `${process.pid}\n`);
			} catch {
				/* 写入 owner 失败不影响互斥本身 */
			}
		} catch (err) {
			if ((err as { code?: string }).code !== "EEXIST") throw err;
			// 陈旧锁接管：超过 STALE 阈值一律视为死锁（持有者已崩）
			try {
				if (Date.now() - statSync(lock).mtimeMs > REGISTRY_LOCK_STALE_MS) {
					unlinkSync(lock);
					continue;
				}
			} catch {
				/* 锁刚被释放：下一轮重试 */
			}
			if (Date.now() > deadline) {
				throw new Error(`registry lock timeout: ${lock}`);
			}
			// 忙等（同步路径；锁临界区只有几毫秒）
			const until = Date.now() + 15;
			while (Date.now() < until) {
				/* spin */
			}
		}
	}
	lockDepth.set(path, 1);
	try {
		return fn();
	} finally {
		lockDepth.set(path, 0);
		try {
			closeSync(fd);
		} catch {
			/* 已关 */
		}
		try {
			unlinkSync(lock);
		} catch {
			/* 竞态下已被陈旧接管者删除 */
		}
	}
}

/** Registry bound to a file path; default is the user-level path. */
export function openRegistry(path = registryPath()) {
	return {
		load(): TabRecord[] {
			return loadFrom(path);
		},
		save(tabs: TabRecord[]): void {
			saveTo(path, tabs);
		},
		/**
		 * Drop records whose window no longer exists on the tmux server and
		 * persist. Returns the reconciled list. Callers pass the authoritative
		 * list-windows output.
		 *
		 * 【空活窗集不落盘（2026-11-20 排查单 A/C 根因修复）】alive.length === 0
		 * 无法区分「tmux 真的没有窗」与「调用方根本没读 tmux」——历史上
		 * seatIdentity 曾以 reconcile([]) 当只读读点用，实际把整份 registry
		 * 清空；下一个认领拍把派遣窗重新记为 auto-adopted（报告契约/席位标记/
		 * originSessionId 全丢 → tab_ack 失账、tab_close "unknown or gone"）。
		 * 现在空集只读不写：真正的清账由带非空活窗集的 reconcile 完成。
		 */
		reconcile(alive: WindowInfo[]): TabRecord[] {
			const aliveIds = new Set(alive.map((w) => w.windowId));
			const current = loadFrom(path);
			if (alive.length === 0) return current; // 空活窗集 = 不可信清账依据：只读不写
			const stale = current.filter((t) => aliveIds.has(t.windowId));
			// Only write when something actually changed (poll-friendly).
			if (current.length !== stale.length) saveTo(path, stale);
			return stale;
		},
		upsert(record: TabRecord): TabRecord[] {
			const tabs = loadFrom(path).filter((t) => t.windowId !== record.windowId);
			tabs.push(record);
			saveTo(path, tabs);
			return tabs;
		},
		remove(windowId: string): TabRecord[] {
			const tabs = loadFrom(path).filter((t) => t.windowId !== windowId);
			saveTo(path, tabs);
			return tabs;
		},
		/**
		 * 锁内 set-if-absent（补录四十七，自动认领专用）：已在册 → 返回 false（不覆盖！
		 * 派遣/手动记录优先于自动认领，绝不降格既有行）；不在册 → 写入并返回 true。
		 * 多扩展实例并发 tick 同一窗：先拿锁者写，后到者读到已在册 → false，不重复落账。
		 */
		adoptIfAbsent(record: TabRecord): boolean {
			return withRegistryLock(path, () => {
				const tabs = loadFrom(path);
				if (tabs.some((t) => t.windowId === record.windowId)) return false;
				saveTo(path, [...tabs, record]);
				return true;
			});
		},
		/**
		 * 锁内定点补丁（认领后补齐 sessionId/sessionFile 用）：按 windowId 合并字段，
		 * 不存在则不动（返回 undefined）。
		 */
		patch(windowId: string, fields: Partial<TabRecord>): TabRecord | undefined {
			return withRegistryLock(path, () => {
				const tabs = loadFrom(path);
				const idx = tabs.findIndex((t) => t.windowId === windowId);
				if (idx < 0) return undefined;
				const cur = tabs[idx];
				if (!cur) return undefined;
				const next = { ...cur, ...fields, windowId };
				tabs[idx] = next;
				saveTo(path, tabs);
				return next;
			});
		},
	};
}

export type TabRegistry = ReturnType<typeof openRegistry>;

/* ------------------------------------------------------------------ */
/* Conflict detection (pure)                                           */
/* ------------------------------------------------------------------ */

/**
 * Which live tab holds this session file, if any. A dispatch targeting an
 * already-held session must be refused (single-writer rule).
 */
export function holderOfSessionFile(
	tabs: TabRecord[],
	sessionFile: string | undefined,
): TabRecord | undefined {
	if (!sessionFile) return undefined;
	return tabs.find((t) => t.sessionFile === sessionFile);
}

export type PinnedSeat = "pm" | "worker";

/**
 * 读点：会话钉死的席位（补录三十·方案 2 拍板 2026-11-17）。按 sessionId 匹配
 * registry 记录（sessionFile 文件名内含 uuid 段，或 attached 记录的 sessionId）。
 * 吸收优先级链的显式与钉座两层（⑤号修复 2026-11-20：此前裸读 .seat 漏掉
 * seatExplicit，用户 /seat 改席后门禁仍按旧钉座/无席判定——回退优先级链最
 * 高层 explicit）。无显式无钉 → undefined（保守回退 env+来件判定）：不动用
 * seatHeuristic，因 seatOf 的无钉语义是「回退邮箱机械判据」，若在此返回启发
 * 式席会把启发式结果固化成「恒定席」，改变门禁回退语义（差异记入回执）。
 */
export function pinnedSeatOf(
	records: TabRecord[],
	sessionId: string | undefined,
): PinnedSeat | undefined {
	if (!sessionId) return undefined;
	const rec = records.find(
		(t) => t.sessionId === sessionId || (t.sessionFile?.includes(sessionId) ?? false),
	);
	if (!rec) return undefined;
	return rec.seatExplicit ?? rec.seat;
}

/**
 * 写点：钉死席位 set-if-absent（幂等）。同一会话文件在首次供给时定席，后续
 * 再供给（任务书 / route adopt）不得翻转——已钉 pm 的会话再接任务书仍是 pm，
 * 已钉 worker 的会话再被 adopt 仍是 worker。无钉 → 写入本次供给形态。
 */
export function pinSeat(
	records: TabRecord[],
	sessionFile: string,
	incoming: PinnedSeat,
): PinnedSeat {
	const rec = records.find((t) => t.sessionFile === sessionFile);
	return rec?.seat ?? incoming;
}

/* ------------------------------------------------------------------ */
/* 席位判定优先级链（席位修复单③，2026-11-18 用户拍板）                  */
/* ------------------------------------------------------------------ */

/**
 * 席位判定优先级链（统一尺，读侧/判定点共用）：
 *   显式 /seat（seatExplicit，last-write-wins）> 钉座 pinSeat（seat 字段，
 *   set-if-absent）> 启发式（qualifiesForPmSeat 同款：会话文件带任务书痕迹
 *   = worker，干净 = pm 候选）。
 * 判定写入点（拍板）：首次供给（dispatch.ts 既有 seatOfPlan 写 seat）、
 * auto-adopt 认领（用与 route 同一把启发式尺子）、用户显式改席（/seat 写
 * seatExplicit）。读侧（route/门禁/看板）一律经 resolveSeat，不再裸读 .seat。
 * 返回席来源（看板行展示：显式/钉/启发）。
 */
export type SeatSource = "explicit" | "pinned" | "heuristic";

export interface SeatVerdict {
	seat: "pm" | "worker";
	source: SeatSource;
}

/** 启发式（拍板③）：无钉无显式时按会话文件痕迹判（与 route 的 qualifiesForPmSeat
 *  同一把尺）。fileText 读不到（sessionFile 缺失/已清理）→ pm 候选（干净常态）。 */
export function seatHeuristic(fileText: string): "pm" | "worker" {
	return /"customType":"project-switch-enter"|---- Dispatch contract:|\[downlink from dispatcher|---- 不可逆操作红线清单/.test(fileText)
		? "worker"
		: "pm";
}

export function resolveSeat(
	record: Pick<TabRecord, "seat" | "seatExplicit" | "sessionFile">,
	readText: (file: string) => string = () => "",
): SeatVerdict {
	if (record.seatExplicit) return { seat: record.seatExplicit, source: "explicit" };
	if (record.seat) return { seat: record.seat, source: "pinned" };
	return { seat: seatHeuristic(record.sessionFile ? readText(record.sessionFile) : ""), source: "heuristic" };
}

/**
 * 显式改席写点（/seat 三职之声明+修复）：last-write-wins 覆盖钉座，历史由
 * system(subtype=seat-set) 事件与 seat-set 次数留痕（调用方落账）。clear =
 * 摘除显式席**并清钉座残留**（补录五十七，2026-11-19 用户拍板：钉座 seat 字段
 * 属供给形态史，但 clear 的语义是「回退启发式重判」——钉座残留会让重判永远
 * 落回 pinned，故一并摘除，registry 里该窗回到无钉无显式态）。
 * 纯函数：返回补丁字段，调用方负责写 registry 与事件。
 */
export function seatSetPatch(
	incoming: "pm" | "worker" | "clear",
): Partial<TabRecord> {
	return incoming === "clear"
		? { seatExplicit: undefined, seat: undefined }
		: { seatExplicit: incoming };
}

/**
 * 副席标注（SEAT-SINGLE-PM 拍板①）：同项目（路径归一）存在活正席（seat=pm 且
 * 未 released）时，该项目其余记录是「副席」。纯函数，零 LLM；渲染层消费。
 * 无 pm 席的项目不产生副席标注（手动窗不拦，只是不当正席）。
 */
export function deputyLabels(tabs: TabRecord[]): Set<string> {
	const byProject = new Map<string, TabRecord[]>();
	for (const t of tabs) {
		if (t.releasedAt) continue;
		const key = t.project.replace(/\/+$/, "") || "/";
		const list = byProject.get(key) ?? [];
		list.push(t);
		byProject.set(key, list);
	}
	const out = new Set<string>();
	for (const list of byProject.values()) {
		const pmIds = new Set(list.filter((t) => t.seat === "pm").map((t) => t.windowId));
		if (pmIds.size === 0) continue;
		for (const t of list) if (!pmIds.has(t.windowId)) out.add(t.label);
	}
	return out;
}

/**
 * 显式建席降席目标（显式建席单，2026-11-18，纯函数）：同项目（路径归一）且未
 * released、排除指定窗（新建席本身）的活正席——统一尺 resolveSeat，但启发式
 * 来源不参与裁决（与 route 多窗同口径：无标记老记录不凭空降席）。老席只有一个
 * 是常态；多席返回全降（调用方逐一 patch）。
 */
export function pmSeatsToDemote(
	tabs: TabRecord[],
	project: string,
	excludeWindowId: string | undefined,
	readText: (file: string) => string = () => "",
): { record: TabRecord; source: SeatSource }[] {
	const key = project.replace(/\/+$/, "") || "/";
	return tabs
		.filter((t) => !t.releasedAt && t.windowId !== excludeWindowId)
		.filter((t) => (t.project.replace(/\/+$/, "") || "/") === key)
		.map((t) => ({ record: t, verdict: resolveSeat(t, readText) }))
		.filter((x) => x.verdict.seat === "pm" && x.verdict.source !== "heuristic")
		.map((x) => ({ record: x.record, source: x.verdict.source }));
}

/** Records for windows that no longer appear in `alive`. Pure helper. */
export function deadRecords(tabs: TabRecord[], alive: WindowInfo[]): TabRecord[] {
	const aliveIds = new Set(alive.map((w) => w.windowId));
	return tabs.filter((t) => !aliveIds.has(t.windowId));
}

/**
 * 工人派遣硬拦截目标（补录五十四，2026-11-18 用户拍板，纯函数）：目标项目
 * （路径归一）存在任何活席（未 released，含启发式正席——口径比 pmSeatsToDemote
 * 更宽：有标记/无标记一概算活席）→ tab_spawn 带任务书的工人派遣改道项目管家
 * （route / tab_message），保证一项目一管家。豁免（调用方判定，本函数不管）：
 * seat:"pm" 建席本身；项目无任何活席（返回空数组即放行）。
 */
export function workerSpawnBlockers(tabs: TabRecord[], project: string): TabRecord[] {
	const key = project.replace(/\/+$/, "") || "/";
	return tabs.filter(
		(t) => !t.releasedAt && (t.project.replace(/\/+$/, "") || "/") === key,
	);
}

/**
 * 调用者本人即该项目活管家席（补录五十四豁免，2026-11-19 用户拍板，纯函数）：
 * 调用会话（按 sessionId / sessionFile 内含 uuid 段匹配，同 pinnedSeatOf 口径）
 * 对应目标项目的未 released 活席，且 resolveSeat 判为 pm → 管家本人派工人放行
 * （章程第一条职责；否则 PM 席一旦落地即无法派人，自指死锁）。
 */
export function callerIsProjectPm(
	tabs: TabRecord[],
	project: string,
	callerSessionId: string | undefined,
	readText: (file: string) => string = () => "",
): boolean {
	if (!callerSessionId) return false;
	const key = project.replace(/\/+$/, "") || "/";
	return tabs.some(
		(t) =>
			!t.releasedAt &&
			(t.project.replace(/\/+$/, "") || "/") === key &&
			(t.sessionId === callerSessionId ||
				(t.sessionFile?.includes(callerSessionId) ?? false)) &&
			resolveSeat(t, readText).seat === "pm",
	);
}
