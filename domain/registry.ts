/**
 * registry — registry 读写唯一入口（角色单字段化·阶段二地层重建，2026-11-25；
 * 沿革 DESIGN-v2.md §6 ownership.ts）。
 *
 * tmux is the source of truth for liveness; this registry is bookkeeping:
 * which windows we spawned, and which session file each holds. One session
 * file may be held by at most one live tab — two pi processes writing the
 * same file is the one hard corruption risk of multi-process tabs.
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync as readFd, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { WindowInfo } from "../core/tab-env.ts";
import { emitEvent } from "../core/events.ts";
import { resolveStateRoot } from "./dispositions.ts";
import { ensureRowTabIdLocked } from "./tab-id.ts";
import { isSessionAlive, procAlive } from "./proc-liveness.ts";
import { isTestEnv, assertNotProductionStateRoot } from "../core/test-guard.ts";

/**
 * Relative-literal row project repair (registry-project-truth single,
 * 2026-12-08): one-time mechanical backfill on registry load. Rows whose
 * project is a relative literal (no leading slash, e.g. the fabricated
 * "code" from the retired dispatch basename fallback) AND that carry a cwd
 * get project = hub root of cwd (nearest AGENTS.md ancestor by plain path
 * walk; none -> cwd itself). Idempotent: absolute projects never touched;
 * relative projects without cwd are left in place (UNDECLARED on the
 * judgment face). Returns repaired rows plus the repair count so callers
 * can log the event.
 */
function repairRelativeLiteralProjects(rows: TabRecord[]): { rows: TabRecord[]; repaired: TabRecord[] } {
	const repaired: TabRecord[] = [];
	const out = rows.map((row) => {
		if (typeof row.project !== "string" || row.project.startsWith("/") || row.project.startsWith("\\")) return row;
		if (typeof row.cwd !== "string" || row.cwd.trim() === "") return row;
		// Walk ancestors for the nearest AGENTS.md (plain path resolution;
		// no declaration parsing, no basename). The cwd itself counts when it
		// holds an AGENTS.md.
		let p = row.cwd.replace(/[\\/]+$/, "");
		let root: string | undefined;
		for (;;) {
			if (p !== "" && existsSync(join(p, "AGENTS.md"))) {
				root = p;
				break;
			}
			const parent = dirname(p);
			if (parent === p) break;
			p = parent;
		}
		const project = root ?? row.cwd.replace(/[\\/]+$/, "");
		if (!project || project === row.project) return row;
		repaired.push({ ...row, project });
		return repaired[repaired.length - 1]!;
	});
	return { rows: out, repaired };
}

export interface TabRecord {
	/** @internal — physical tmux key; ONLY infra/tmux-adapter.ts may join on
	 *  it (DESIGN-TMUX-ADAPTER §3.2). Consumption layers see PublicTabRecord. */
	windowId: string;
	/** Display label at spawn time (user may have renamed the window since). */
	label: string;
	/** Project directory the tab works in. */
	project: string;
	/** Session file the tab opened, if any. */
	sessionFile?: string;
	/** True when the tab was opened by the user (manual), not dispatched. */
	manual?: boolean;
	/** Creator fact (reopen-creator-rights, 2026-12-10): WHO created this
	 *  tab — written once at creation by every entry path. kind "origin" =
	 *  created from a pi session (tab_spawn, tab_reopen, auto-adopt never
	 *  fabricates it: a window adopted by the ticker without first-hand
	 *  evidence stays kind "unknown"); "user" = created directly by the
	 *  user (manual command); "unknown" = no first-hand evidence. This is a
	 *  FACT, distinct from the report contract (dispatched/reportTarget —
	 *  a role): close rights follow createdBy, not the contract. Old rows
	 *  without the field are treated as unknown (fail-closed, stay
	 *  protected). */
	createdBy?: { kind: "origin" | "user" | "unknown"; sessionId?: string };
	/** 派遣形态哨兵（origin-retire 单 2026-12-02）：spawn 派遣路径落 true；取代
	 *  退役的 originSessionId 作「出生/纪律面」判据（dispatchedForm）。 */
	dispatched?: boolean;
	// origin-retire 单（2026-12-02）：originSessionId（派遣出身会话 id）已退役——
	// 审计追溯降级到事件流（events.jsonl 只追加）；投递路由改归属判据
	// (report-target). Read side does not consume it; old residual values are ignored.
	/** 护栏 20：同仓并发时的显式 branch/worktree 隔离声明（可选，向后兼容）。 */
	branch?: string;
	/** 持有释放（护栏 20 相位修正 2026-11-08）：回执（return_project）或自退
	 *  （tombstone）到达即置——存活但已交付的 tab 不再阻挡同仓新派遣。 */
	releasedAt?: string;
	/** F4 dead-row release (2026-12-11): why the row was released (tab-released event mirror). */
	releasedReason?: string;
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
	/** 角色标记·单字段（角色单字段化重构·阶段一，2026-11-25）：本 tab 的角色。
	 *  pm = 项目管家角色；缺省/worker = 任务工人。显式 /role（或 tab_spawn
	 *  role:"pm" 建管家供给）为唯一升为管家通道；无启发式推断。老记录无此字段 →
	 *  视为 worker（缺省）。 */
	role?: "pm" | "worker";
	/** 角色字段·一次性迁移标记（role-rename 单，2026-12-02）：registry 首次读盘把
	 *  旧字段 seat 搬成 role 并写本标记后，迁移代码可删（删除条件：全部窗 reload
	 *  后任一进程读盘即完成迁移；此标记存在 = 迁移已发生）。 */
	rolesMigratedAt?: string;
	/** Report recipient (pull-mode leg B): dispatcher session id recorded at
	 *  dispatch time and inherited down the dispatch chain. Absent = fall back
	 *  to the project's current PM row (auto-adopted external sessions). */
	reportTarget?: string;
	/** tab 身份单账本（BACKLOG 3b45982，2026-11-22 用户拍板「不做兼容层」）：
	 *  本 tab 的邮箱目录。不可由 originSessionId 确定性推导（deps.mailboxDir 可注入），
	 *  故为行字段；dispatch 在 spawn 后写行时补齐。 */
	mailbox?: string;
	// origin-retire 单（2026-12-02）：originCwd/originFile（派遣 origin 坐标）随
	// 出身一并退役——面包屑机制保留但不再由行值重建。
	/** T 序号 tab 标识（TAB-IDENTITY §一，2026-11-30）：全局单调永不重用；绑定
	 *  sessionId（绑定对象不是窗口）——换窗保号，会话替换行换新号（旧号从行上
	 *  消失即作废，寻的报「已终止」）。老行无字段 = 惰性待发（首次触碰时分配）。 */
	tabId?: string;
	/** U4 (DESIGN-SESSION-IDENTITY §8-1): the pid this seat's process declared
	 *  (written once by the claiming path from the process's own pid, never
	 *  guessed). Empty-seat recycling reads it: declared pid alive -> never
	 *  recycled by age; dead -> released. Absent -> the 30m age rule applies. */
	pid?: number;
	/** 进程实际工作目录（manifest 腿 2 §4.3）：身份与 cwd 分离——project 是声明
	 *  解析出的归属项目（枢纽根），cwd 只作显示与 bash 默认目录，不参与任何归属
	 *  判定。老行无字段：显示层回落 project；判定层只读 project。 */
	cwd?: string;
}

/** Public registry projection (DESIGN-TMUX-ADAPTER §3.2): the consumption
 *  layer (domain/board/tools/dispatch/tests) reads rows WITHOUT the raw
 *  tmux window id — it cannot store, join or print what it never sees. */
export type PublicTabRecord = Omit<TabRecord, "windowId">;

/** Read a row's physical key (controlled exit; never join on it downstream). */
export function physicalKeyOf(row: { windowId?: string }): string | undefined {
	return row.windowId;
}

/**
 * Controlled Layer-1 join exit: find a row by its physical window key. This is
 * the ONLY sanctioned way for consumption code to resolve a physical key to a
 * row (the key itself was resolved by tab-address/adapter upstream); the raw
 * `.windowId` property access stays inside this Layer-1 file.
 *
 * U4 (DESIGN-SESSION-IDENTITY I3): the key is an ACTION/display face only.
 * Identity paths (session_start, /role) never call this - they resolve rows
 * by sessionId. The whitelist of callers lives in the structural grep lock
 * (test/u4-identity.test.ts): select-window, sendKeys, window-name refresh,
 * dead-tab display.
 */
export function rowByPhysicalKey<R extends { windowId?: string }>(rows: readonly R[], key: string | undefined): R | undefined {
	return key === undefined ? undefined : rows.find((r) => r.windowId === key);
}

/* ------------------------------------------------------------------ */
/* Identity face (U4, DESIGN-SESSION-IDENTITY): sessionId is the key    */
/* ------------------------------------------------------------------ */

/**
 * Registry row resolution by SESSION identity (U4 rule 1): the window key
 * never appears here. This is the single read point for "my row" on the
 * session_start and /role identity paths.
 */
export function rowBySessionId<R extends { sessionId?: string; sessionFile?: string }>(
	rows: readonly R[],
	sessionId: string | undefined,
): R | undefined {
	const sid = typeof sessionId === "string" ? sessionId.trim() : "";
	if (!sid) return undefined;
	return rows.find(
		(r) =>
			r.sessionId === sid ||
			// F3 (2026-12-11): the sessionFile fallback NEVER matches a row without
			// a sessionId. A dispatched empty seat's sessionFile already embeds the
			// child's session id (dispatch writes the prepared file) — matching it
			// made the EMPTY row "hit" rule 1 with its own future session and
			// rejected the seat token as duplicate-session (production T8612/T8622:
			// rows stayed sessionId:null while the workers ran full turns). An
			// unbound row must be fillable by the token, not pre-matched by a path.
			(typeof r.sessionId === "string" && r.sessionId.trim() !== "" && (r.sessionFile?.includes(sid) ?? false)),
	);
}

/** Where a sessionId appears on more than one row (I1 reconcile anomaly). */
export function duplicateSessionIds(rows: readonly TabRecord[]): Map<string, TabRecord[]> {
	const bySid = new Map<string, TabRecord[]>();
	for (const r of rows) {
		const sid = typeof r.sessionId === "string" ? r.sessionId.trim() : "";
		if (!sid) continue;
		bySid.set(sid, [...(bySid.get(sid) ?? []), r]);
	}
	return new Map([...bySid].filter(([, v]) => v.length > 1));
}

/** One identity event (append-only events.jsonl; I6: no event, no identification). */
export type IdentityEventShape =
	| { subtype: "seat-filled"; by: "token" | "self-claim"; sessionId: string }
	| { subtype: "inherited"; fromSessionId: string; toSessionId: string; role: "pm"; readdressed: number }
	| { subtype: "tab-offline"; sessionId: string; reason: "user-new"; newSessionId?: string };

export function emitIdentityEvent(tabId: string | undefined, ev: IdentityEventShape, stateRoot?: string): void {
	try {
		emitEvent({
			type: "system",
			...ev,
			tabId,
		} as never, { ...(stateRoot ? { stateRoot } : {}) });
	} catch {
		/* event face unavailable: the registry write itself already happened */
	}
}

/**
 * Claim a session identity onto an EMPTY row (U4 rule 2, seat token). Fails
 * when the row is missing, already identified (the token is spent), or the
 * sessionId is already claimed elsewhere (I1). One seat-filled event per
 * successful claim (I6).
 */
export function claimSeat(
	reg: TabRegistry,
	tabId: string,
	sessionId: string,
	sessionFile: string | undefined,
	stateRoot?: string,
): { ok: boolean; reason: "no-row" | "occupied" | "duplicate-session" | "claimed" } {
	const rows = reg.load();
	const row = rows.find((r) => r.tabId === tabId);
	if (!row) return { ok: false, reason: "no-row" };
	if (typeof row.sessionId === "string" && row.sessionId.trim() !== "") return { ok: false, reason: "occupied" };
	if (rowBySessionId(rows, sessionId)) return { ok: false, reason: "duplicate-session" };
	const patched = reg.mutateByTabId(tabId, { sessionId, ...(sessionFile ? { sessionFile } : {}) });
	if (!patched) return { ok: false, reason: "no-row" };
	emitIdentityEvent(tabId, { subtype: "seat-filled", by: "token", sessionId }, stateRoot);
	return { ok: true, reason: "claimed" };
}

/** Default empty-seat age (30m; only for rows that never declared a pid). */
export const DEFAULT_EMPTY_SEAT_AGE_MS = 30 * 60 * 1000;

/** One empty-seat release plan row (sweep output). */
export interface EmptySeatRelease {
	tabId: string;
	reason: string;
}

/**
 * Empty seat recycling (decision 2026-12-11): a row with NO sessionId is
 * released when its pid is dead; only a row that never declared a pid falls
 * to the age rule (30m). Window existence is NOT an input. Pure planner;
 * execute with reg.removeByTabIds.
 */
export function planEmptySeatSweep(
	rows: readonly TabRecord[],
	opts?: { nowMs?: number; maxAgeMs?: number },
): EmptySeatRelease[] {
	const nowMs = opts?.nowMs ?? Date.now();
	const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_EMPTY_SEAT_AGE_MS;
	const out: EmptySeatRelease[] = [];
	for (const row of rows) {
		if (typeof row.sessionId === "string" && row.sessionId.trim() !== "") continue; // identified: not empty
		if (row.releasedAt) continue; // already released
		if (row.pid !== undefined) {
			if (!procAlive(row.pid)) out.push({ tabId: row.tabId ?? "", reason: `declared pid ${row.pid} is dead` });
			continue; // pid declared (alive): never released by age
		}
		const age = nowMs - Date.parse(row.createdAt);
		if (Number.isFinite(age) && age > maxAgeMs) out.push({ tabId: row.tabId ?? "", reason: "never declared a pid and over the empty-seat age (30m)" });
	}
	return out;
}

/**
 * F4 dead-row release planner (2026-12-11 user decision + taskbook
 * obligations-followup): the U4 empty-seat rule only covers rows WITHOUT a
 * sessionId. A row whose session is dead must also be released by the tick
 * (sanctioned writer; one `tab-released` event per row with a reason). The
 * release is a REGISTRY ROW write + one event — never an action on any window:
 * a row whose windowId points at an ALIVE window running ANOTHER session (the
 * T8593 shape — test pollution left the PM's own window key on the row) is
 * still released as a ROW, and that live window is never touched from here.
 * Session-death inputs are first-hand facts only: the row's pid / the pid the
 * session declared via writeProcDeclare is not alive, or no pid at all and no
 * live ctl snapshot (U1 four-step death).
 */
export interface DeadRowRelease {
	tabId: string;
	reason: string;
}

export function planDeadRowSweep(
	rows: readonly TabRecord[],
	opts?: { nowMs?: number; procRoot?: string; liveWindowIds?: ReadonlySet<string> },
): DeadRowRelease[] {
	void opts?.nowMs;
	const out: DeadRowRelease[] = [];
	for (const row of rows) {
		if (row.releasedAt) continue; // already released
		const sid = typeof row.sessionId === "string" ? row.sessionId.trim() : "";
		if (!sid) continue; // empty seats are the empty-seat sweep's domain
		// Window fact is INFORMATIONAL only (reason text). Release = a registry row
		// write + one event, never an action on any window: a row whose windowId
		// points at an ALIVE window running ANOTHER session (the T8593 shape —
		// test pollution left the PM's own window key on the row) is still released
		// as a ROW, and that live window is never touched from here.
		// Session death = the U1 four-step primitive (isSessionAlive): snapshot
		// declaration + /proc + proc-declaration consistency. First-hand facts only.
		const verdict = isSessionAlive(sid, resolveStateRoot(), { ...(opts?.procRoot ? { procRoot: opts.procRoot } : {}) });
		if (verdict.alive) continue;
		out.push({
			tabId: row.tabId ?? "",
			// The window id stays out of the copy (winid-residue: window ids never
			// surface in reason text); the alive/gone fact is plain wording only.
			reason:
				`session ${sid.slice(0, 8)} is dead (${verdict.reason}); its window ` +
				(opts?.liveWindowIds?.has(row.windowId ?? "") ? "is alive but not this row's session" : "is gone"),
		});
	}
	return out;
}
/* ------------------------------------------------------------------ */
/* Layer-1 physical-key exits (gate 2 scan ③ controlled doors)          */
/* ------------------------------------------------------------------ */

/**
 * Controlled registry write exit: patch a row by identity (tabId / sessionId /
 * label) instead of the physical window key. Replaces every consumer-side
 * `registry.patch(row.windowId, ...)` — the physical key never reaches the
 * consumption layer. Returns the updated row or undefined (no such row).
 */
/** Physical window key type (Layer-1 door): declared ONLY here; consumption
 *  modules reference it by name so they never declare a windowId field of their
 *  own (gate 2 scan 2). */
export type RegistryRowPhysicalKey = string;

export function patchByIdentity(
	reg: TabRegistry,
	ref: { tabId: string } | { sessionId: string } | { label: string },
	fields: Partial<TabRecord>,
): TabRecord | undefined {
	const rows = reg.load();
	let row: TabRecord | undefined;
	if ("tabId" in ref) row = rows.find((t) => t.tabId === ref.tabId);
	else if ("sessionId" in ref) row = rows.find((t) => t.sessionId === ref.sessionId);
	else row = rows.find((t) => t.label === ref.label);
	if (!row) return undefined;
	// Patch by the row's own physical key (inside the Layer-1 file).
	const key = physicalKeyOf(row);
	return key !== undefined ? reg.patch(key, fields) : undefined;
}

// 状态目录沿革：原用 pi-project-switcher 名，2026-11-24 停机窗口整体迁至
// pi-tab-orchestra（A 方案无兼容层，旧名 env/路径已不识别）。
// U4 incident hardening (2026-12-11 production leak): the registry lives IN
// the state root. The path is DERIVED from the resolved state root
// (PI_TAB_ORCHESTRA_STATE_ROOT -> <root>/tabs.json), so a test or e2e child
// that isolates its state root can never write the production tabs.json —
// the megaphone.test.ts leak wrote fixture rows into production exactly
// because the old override-only path ignored the state root. An explicit
// PI_TAB_ORCHESTRA_REGISTRY remains legal ONLY INSIDE the isolated root
// (enforced by the test guard below).
function defaultRegistryPath(): string {
	return join(resolveStateRoot(), "tabs.json");
}

/**
 * Registry path = derived from the state root (<stateRoot>/tabs.json);
 * `PI_TAB_ORCHESTRA_REGISTRY` is honored only when it does not point at (or
 * under) the production state root (in test env that is a hard throw).
 */
export function registryPath(): string {
	const override = process.env["PI_TAB_ORCHESTRA_REGISTRY"]?.trim();
	const derived = defaultRegistryPath();
	if (!override) return derived;
	if (isTestEnv()) {
		// Structural lock (deliverable 11): a test process may never redirect the
		// registry to (or under) the production state root - the megaphone leak
		// wrote fixture rows into the production tabs.json exactly because the
		// old override-only path ignored the state root.
		assertNotProductionStateRoot(override);
	}
	return override;
}

/**
 * Repair event sink (registry-project-truth single): the Layer-1 load path
 * is event-free by design; the production wiring (setRegistryRepairSink)
 * injects an emitter so each repaired row leaves a system(repair) event.
 * Injectable for tests; undefined = repairs happen silently on disk.
 */
type RegistryRepairSink = (repaired: TabRecord[]) => void;
let repairEventSink: RegistryRepairSink | undefined;

export function setRegistryRepairSink(sink: RegistryRepairSink | undefined): void {
	repairEventSink = sink;
}

/* ------------------------------------------------------------------ */
/* Load / save (atomic)                                                */
/* ------------------------------------------------------------------ */

function loadFrom(path: string): TabRecord[] {
	try {
		if (!existsSync(path)) return [];
		const parsed = JSON.parse(readFileSync(path, "utf8")) as {
			tabs?: (TabRecord & { seat?: unknown })[];
			rolesMigratedAt?: string;
		};
		if (!Array.isArray(parsed.tabs)) return [];
		const rows = parsed.tabs.filter((t) => t && typeof t.windowId === "string");
		// registry-project-truth single (2026-12-08): one-time mechanical repair
		// of relative-literal project rows (fabricated basename identity). Runs
		// before the seat migration so both fixes land in one rewrite; repairs
		// are computed per load and only written when something changed (read
		// side must stay side-effect-free on clean files).
		const { rows: repairedRows, repaired } = repairRelativeLiteralProjects(rows);
		// role-rename 单（2026-12-02）：seat→role 一次性迁移。读侧兼容旧字段：
		// role ?? seat（显式优先），搬完写 rolesMigratedAt 标记落盘（幂等——
		// 标记在即不再迁移，之后本迁移块可整体删除）。
		const needsMigration = !parsed.rolesMigratedAt && rows.some((t) => "seat" in t);
		const migrated = needsMigration
			? repairedRows.map((t) => {
					const { seat, ...rest } = t as TabRecord & { seat?: "pm" | "worker" };
					return rest.role === undefined && (seat === "pm" || seat === "worker") ? { ...rest, role: seat } : rest;
				})
			: repairedRows;
		if (needsMigration || repaired.length > 0) {
			try {
				saveTo(path, migrated, new Date().toISOString());
				// Repair audit trail: one system event per repaired row (idempotent -
				// a repaired row has an absolute project and never matches again).
				if (repaired.length > 0) repairEventSink?.(repaired);
			} catch {
				/* 落盘失败不阻断读：读侧兼容本就生效，下次读再试 */
			}
		}
		return migrated;
	} catch {
		return []; // corrupt file: start fresh rather than block tab features
	}
}

function saveTo(path: string, tabs: TabRecord[], rolesMigratedAt?: string): void {
	// Defense in depth (2026-12-11 leak): the write face itself refuses the
	// production state root in test env - a caller that resolved a production
	// path through any route cannot land fixture rows in tabs.json.
	assertNotProductionStateRoot(path);
	const dir = join(path, "..");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(rolesMigratedAt ? { tabs, rolesMigratedAt } : { tabs }, null, "\t"));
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
		 * roleIdentity 曾以 reconcile([]) 当只读读点用，实际把整份 registry
		 * 清空；下一个认领拍把派遣窗重新记为 auto-adopted（报告契约/角色标记/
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
			const tabs = loadFrom(path);
			// I1 (U4): the session identity is the key - a second row claiming the
			// same sessionId is refused (write-face guard; reconcile reports any
			// duplicate that predates this guard as an anomaly).
			const incomingSid = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
			if (incomingSid && tabs.some((t) => (t.sessionId === incomingSid || t.sessionFile?.includes(incomingSid)))) {
				throw new Error(`registry I1 refusal: session ${incomingSid.slice(0, 8)} is already bound to another row`);
			}
			// U4 (S7 + S16): the window key NEVER evicts a row that carries a live
			// session identity (the T8436 identity-theft case). Two rows may share a
			// windowId (a published empty seat + the session that self-claimed in the
			// same physical window); empty seats die via the pid/age sweep. What DOES
			// replace a same-window row: an AUTHORITATIVE registration (dispatched /
			// manual / session-bearing) over a bare auto-adopted row (the
			// adopt-vs-dispatch race: registration wins, never downgrades).
			const authoritative =
				record.dispatched || record.manual || (typeof record.sessionId === "string" && record.sessionId.trim() !== "");
			const others = tabs.filter((t) => {
				if (t.tabId === record.tabId) return false;
				if (record.sessionId && t.sessionId === record.sessionId) return false;
				if (authoritative &&
					t.windowId === record.windowId &&
					!(typeof t.sessionId === "string" && t.sessionId.trim() !== "") &&
					t.type === "auto-adopted") return false; // bare adopted row loses to registration
				return true;
			});
			// T 号（tab-id 单）：spawn/attach/认领建行/自证回填建行首次落行即发号
			//（锁内同临界区；行已带号（再锚定覆写路径）则保持原号不重发）。
			const withId =
				typeof record.tabId === "string" && /^T\d+$/.test(record.tabId)
					? record
					: { ...record, tabId: ensureRowTabIdLocked(record, tabs, () => {}) };
			saveTo(path, [...others, withId]);
			return loadFrom(path);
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
				// T 号（tab-id 单，2026-11-30）：自动认领首次纳管即发号（锁内同临界区）。
				const withId = { ...record, tabId: ensureRowTabIdLocked(record, tabs, (r) => { const i = tabs.findIndex((t) => t.windowId === r.windowId); if (i >= 0) tabs[i] = r; }) };
				saveTo(path, [...tabs, withId]);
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
				// U4: an explicit fields.windowId updates the row's window cache (rule 1
				// refresh); otherwise the patch keeps the key the row was found by.
				const next = { ...cur, ...fields, windowId: fields.windowId ?? windowId };
				// T 号惰性发号（tab-id 单）：行无号 → 锁内分配；调用方显式传 tabId:
				// undefined（换会话作废旧号，in 判定区分「未传」与「显式清位」）时不清
				// 补号，由会话身份回填拍再发新号。
				if (!/^T\d+$/.test(String(next.tabId ?? "")) && !("tabId" in fields)) {
					next.tabId = ensureRowTabIdLocked(cur, tabs, () => {});
				}
				if (typeof next.tabId !== "string" || !/^T\d+$/.test(next.tabId)) delete next.tabId;
				// I1 (U4): a patch may not anchor a second row to an already-claimed sessionId.
				const nextSid = typeof next.sessionId === "string" ? next.sessionId.trim() : "";
				if (nextSid && tabs.some((t) => t !== cur && (t.sessionId === nextSid || t.sessionFile?.includes(nextSid)))) {
					throw new Error(`registry I1 refusal: session ${nextSid.slice(0, 8)} is already bound to another row`);
				}
				tabs[idx] = next;
				saveTo(path, tabs);
				return next;
			});
		},
		/**
		 * U4 rule 3/4 write face: mutate one row by TAB ID inside the registry lock
		 * (re-anchor a PM row to the new session, etc). Not-found -> undefined.
		 */
		mutateByTabId(tabId: string, fields: Partial<TabRecord>): TabRecord | undefined {
			return withRegistryLock(path, () => {
				const row = loadFrom(path).find((r) => r.tabId === tabId);
				return row ? this.patch(row.windowId, fields) : undefined;
			});
		},
		/**
		 * U4: patch every row matching a predicate inside the lock (single
		 * read-modify-write; replaces N sequential keyed patches).
		 */
		patchWhere(match: (row: TabRecord) => boolean, fields: Partial<TabRecord>): TabRecord[] {
			return withRegistryLock(path, () => {
				const tabs = loadFrom(path);
				const out: TabRecord[] = [];
				for (const t of tabs) {
					if (!match(t)) continue;
					const patched = this.patch(t.windowId, fields);
					if (patched) out.push(patched);
				}
				return out;
			});
		},
		/**
		 * U4 empty-seat release executor: remove rows by tabId inside one lock
		 * pass (the sweep planner is pure; only this face writes).
		 */
		removeByTabIds(tabIds: readonly string[]): number {
			if (tabIds.length === 0) return 0;
			return withRegistryLock(path, () => {
				const drop = new Set(tabIds);
				const tabs = loadFrom(path);
				const next = tabs.filter((t) => !drop.has(t.tabId ?? ""));
				if (next.length === tabs.length) return 0;
				saveTo(path, next);
				return tabs.length - next.length;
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

export type PinnedRole = "pm" | "worker";
/** Records for windows that no longer appear in `alive`. Pure helper. */
export function deadRecords(tabs: TabRecord[], alive: WindowInfo[]): TabRecord[] {
	const aliveIds = new Set(alive.map((w) => w.windowId));
	return tabs.filter((t) => !aliveIds.has(t.windowId));
}

