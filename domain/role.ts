/**
 * role — 角色语义唯一正本（角色单字段化·阶段二地层重建，2026-11-25）：判定读侧
 * （resolveRole）+ 写点（roleSetPatch / pinnedRoleOf / pinRole）+ 一项目一管家
 * 判定（pmRolesToDemote / workerSpawnBlockers / callerIsProjectPm）+ 原 role-op 变更路径（/role 命令与 tab_role 工具共用）（/role 命令与 tab_role 工具共用）。
 *
 * 用户拍板（2026-11-19，tab_role 工具单）：agent 侧获得与人侧 /role 同套语义的
 * 角色操作工具；实现上把 /role handler 的「变更」段抽成本模块共享函数，命令与
 * 工具各包一层 UI（notifyQuiet / textResult），不造第二份实现。
 *
 * 角色单字段化（2026-11-25）：role 单字段，clear 退役为 worker 别名
 * （对外文案按 worker 呈现，内部不保留 clear 分支）；一项目一管家硬约束——
 * 升为管家遇同项目已有他活 PM → 硬拒绝并提示 --force；--force 接管 = 旧 PM
 * 同动作降 worker（事件留痕，回执点名）。
 * 护栏（registry 写面在 domain/registry.ts，角色字段补丁经 roleSetPatch）：
 *  1. action 只收 pm | worker（clear 归一为 worker）；
 *  2. 非纳管窗拒改；/detach 排除窗拒改（不在纳管面 = 无角色可改）；
 *  3. 本会话不可自改（tmux.currentWindowId 比对——改自家角色是自我拔插）；
 *  4. 目标钉 pm 时同项目已有他活 PM → 提示不硬拒（显式角色 last-write-wins）；
 *  5. registry.patch 失败如实报错；
 *  6. 每次改动 emitEvent system(role-set) 留痕，by 由调用方署名
 *     （人侧 "user:/role"，agent 侧 "agent:tab_role"）。
 */
import { emitEvent } from "../core/events.ts";
import { physicalKeyOf, rowByPhysicalKey, rowBySessionId, type RegistryRowPhysicalKey, type TabRecord, openRegistry } from "./registry.ts";
import { sameRepo } from "./repo-identity.ts";
import { projectOf } from "./project-manifest.ts";
import { sessionHomeRow } from "./convocation.ts";
import { allows, gate, pathTarget } from "./gates.ts";
import { relation, type Caller } from "./relation.ts";
import { resolveTabAddress, type AddressableRow } from "./tab-address.ts";
import { rolePmIdempotentCheck } from "./liveness.ts";


export type PinnedRole = "pm" | "worker";

/**
 * 读点：会话钉死的角色（角色单字段化：单字段 role，缺省 worker）。按
 * sessionId 匹配 registry 记录（sessionFile 文件名内含 uuid 段，或 attached
 * 记录的 sessionId）。无行/无字段 → undefined（保守回退调用方既有判据）。
 */
export function pinnedRoleOf(
	records: TabRecord[],
	sessionId: string | undefined,
): PinnedRole | undefined {
	if (!sessionId) return undefined;
	const rec = records.find(
		(t) => t.sessionId === sessionId || (t.sessionFile?.includes(sessionId) ?? false),
	);
	if (!rec) return undefined;
	return rec.role;
}

/**
 * 写点：钉死角色 set-if-absent（幂等）。同一会话文件在首次供给时定角色，后续
 * 再供给（任务书 / route adopt）不得翻转——已钉 pm 的会话再接任务书仍是 pm，
 * 已钉 worker 的会话再被 adopt 仍是 worker。无钉 → 写入本次供给形态。
 */
export function pinRole(
	records: TabRecord[],
	sessionFile: string,
	incoming: PinnedRole,
): PinnedRole {
	const rec = records.find((t) => t.sessionFile === sessionFile);
	return rec?.role ?? incoming;
}

/* ------------------------------------------------------------------ */
/* 角色判定（角色单字段化，2026-11-25）                          */
/* ------------------------------------------------------------------ */

/**
 * 角色判定（统一尺，读侧/判定点共用）：单字段 role——pm 即管家，其余（worker
 * 或缺省）一律 worker。三层来源（explicit/pinned/heuristic）与启发式推断已
 * 坍缩退役：显式 /role（或 role:"pm" 建管家供给）是唯一升为管家写点，读侧只认
 * registry 现势字段。
 */
export function resolveRole(
	record: Pick<TabRecord, "role">,
): "pm" | "worker" {
	return record.role === "pm" ? "pm" : "worker";
}

/**
 * 显式改角色写点（/role 与 tab_role 共用）：last-write-wins 覆盖，历史由
 * system(subtype=role-set) 事件留痕（调用方落账）。clear 已退役为 worker
 * 别名（调用方归一后传入），本函数只收 pm | worker。
 * 纯函数：返回补丁字段，调用方负责写 registry 与事件。
 */
export function roleSetPatch(
	incoming: "pm" | "worker",
): Partial<TabRecord> {
	return { role: incoming };
}

/**
 * 【已退役 2026-11-26】副角色标注（ROLE-SINGLE-PM 拍板①）：唯一消费点是身份列
 * （identityTagResolver），worker 身份列细分收平单（2026-11-25 拍板）把副管家/
 * 认领/派遣三态统一 [工人] 后，本函数变成死代码，随单退役（grep 断言零引用）。
 * 保留类型与纯函数体供历史对照；不得新增调用。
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
		// Identity join by tabId (gate 2 scan 3): window identity == row identity.
		const pmIds = new Set(list.filter((t) => t.role === "pm").map((t) => t.tabId));
		if (pmIds.size === 0) continue;
		for (const t of list) if (!pmIds.has(t.tabId)) out.add(t.label);
	}
	return out;
}

/**
 * 显式建管家降为工人目标（角色单字段化，纯函数）：同项目（路径归一）且未
 * released、排除指定窗（新建管家本身）的活管家（role=pm）。老行只有一个是
 * 常态；多行返回全降（调用方逐一 patch）。
 */
export function pmRolesToDemote(
	tabs: TabRecord[],
	project: string,
	excludeTabId: string | undefined,
): TabRecord[] {
	const key = project.replace(/\/+$/, "") || "/";
	// Exclude by row identity (tabId, gate 2 scan 3) — the physical key named the
	// same row; identity exclusion is tabId equality.
	return tabs
		.filter((t) => !t.releasedAt && t.tabId !== excludeTabId)
		.filter((t) => (t.project.replace(/\/+$/, "") || "/") === key)
		.filter((t) => t.role === "pm");
}


export type RoleAction = "pm" | "worker";
export const ROLE_ACTIONS: readonly RoleAction[] = ["pm", "worker"];
/** clear 退役别名（阶段一③）：对外仍接受，内部归一为 worker。 */
const ROLE_ACTION_ALIASES: Record<string, RoleAction> = { pm: "pm", worker: "worker", clear: "worker" };

export function isRoleAction(a: string): a is RoleAction {
	return a in ROLE_ACTION_ALIASES;
}

/** action 归一（含 clear→worker 别名）。调用前先经 isRoleAction。 */
export function normalizeRoleAction(a: string): RoleAction {
	return ROLE_ACTION_ALIASES[a] ?? (a as RoleAction);
}

/**
 * /role 传统：窗口 id 可省略 @ 前缀。（winid-residue 单 2026-12-04 更名：语义是
 * 「命令入参窗引用归一」，与角色无关。）
 */
export function normalizeWindowRef(raw: string): string {
	return raw.startsWith("@") ? raw : `@${raw}`;
}

/**
 * 回执/清单行身份段（winid-residue 单 2026-12-04，tab-id 规则 7 同口径）：
 * C/D 类文案用 —— 有 T 号 → `label (T12)`；无号 → 只写 label（窗 id 不示人）。
 */
export function tabRef(row: { label?: string; tabId?: string }): string {
	const id = typeof row.tabId === "string" && /^T\d+$/.test(row.tabId) ? row.tabId : null;
	return id ? `${row.label ?? "?"} (${id})` : `${row.label ?? "unknown tab"}`;
}

export type RoleOpLevel = "info" | "warning" | "error";

export interface RoleChangeOutcome {
	ok: boolean;
	level: RoleOpLevel;
	message: string;
}

/** role-op 的场地依赖（tmux/registry/排除清单），由调用方注入，纯逻辑可测。 */
export interface RoleOpDeps {
	/** 纳管面权威 TabRecord 列表（调用方先对 tmux 活窗做 registry.reconcile）。 */
	listTabs(): TabRecord[];
	/** registry.patch（写角色单字段）。 */
	/** registry.patch (physical key; internal seam) */
	patch(tmuxWindowId: string, patch: Partial<TabRecord>): TabRecord | undefined;
	/** U4: mutate one row by tabId (identity-addressed role writes). */
	mutateByTabId(tabId: string, fields: Partial<TabRecord>): TabRecord | undefined;
	/** 本进程所在 tmux 窗口 id（自改护栏比对用）。 */
	currentWindowId(): Promise<string | undefined>;
	/** 该窗是否在 /detach 排除清单内。 */
	/** U4: the exclusion set is keyed by physical window id (the /detach list
	 *  face); the judgment input is the resolved ROW - callers wrap it and read
	 *  the key through the Layer-1 controlled exit. */
	excludedByRow(row: TabRecord): boolean;
	/**
	 * U4: this process's own session id - the /role identity path resolves
	 * rows by THIS session's sessionId only (rule "my row" = first-hand
	 * fact). undefined = the caller cannot self-identify (implicit-self
	 * addressing then fails honestly instead of guessing).
	 */
	ownSessionId?: string;
}

/**
 * 呈现层翻译（2026-11-24 序号化三件套②；窗 id 退役单 2026-12-01 收敛）：窗标识 →
 * 「T37·窗名」人机形态（所见即所寻址）。行无 T 号 → 只显 label（tmux 窗 id 是协议层
 * 实现细节，不再示人）。内部 id 保留在 details/事件层；呈现层一律经此函数。
 */
export function windowDisplayForm(
	/** physical tmux key (internal; callers resolved it upstream) */
	tmuxWindowId: string,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- physical-row projection (read-only)
	rows: { windowId: RegistryRowPhysicalKey; label?: string; tabId?: string }[],
	_indexByWindowId?: Map<string, number>,
): string {
	const row = rowByPhysicalKey(rows, tmuxWindowId);
	if (!row?.label) return row?.tabId ?? tmuxWindowId;
	return typeof row.tabId === "string" && /^T\d+$/.test(row.tabId)
		? `${row.tabId}·${row.label}`
		: row.label;
}

/**
 * 角色操作回执呈现层翻译（三件套②；窗 id 退役单 2026-12-01 收敛）：把 message 里的
 * 裸窗 id 形态换成人机「T37·窗名」形态（内部寻址 id 不变，只改呈现）。行无 T 号 →
 * 只显 label（窗 id 是 tmux 协议层实现细节，不再示人）。缺失行原文保留（如实留缺不猜）。
 */
export function translateWindowIdsInMessage(
	message: string,
	rows: { windowId: RegistryRowPhysicalKey; label?: string; tabId?: string }[],
	_indexByWindowId?: Map<string, number>,
): string {
	let out = message;
	for (const r of rows) {
		if (!r.label) continue;
		// tab-id 口径（规则 7）：翻译目标 = T 号；行无号只显 label（窗 id 不示人）。
		const addressing = typeof r.tabId === "string" && /^T\d+$/.test(r.tabId) ? r.tabId : null;
		if (!addressing) continue;
		const display = `${addressing}·${r.label}`;
		const key = physicalKeyOf(r);
		const esc = (key ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		out = out.replace(new RegExp(`(?<![\\w@%])${esc}(?![\\d·])`, "g"), display);
	}
	return out;
}

/**
 * 变更一个 tab 的显式角色。windowId 已由调用方（或本函数内部 normalize）规整；
 * by 是留痕署名。返回统一形状的处置结果，UI 层按 level 呈现。
 */
/**
 * Change a tab's explicit role (U4: identity resolution is sessionId-only).
 * Addressing forms:
 *   - "self" (implicit /role in this window / tab_role this session) -> resolve
 *     the row by deps.ownSessionId; not found = honest error (this session has
 *     no row), never guessed from a window.
 *   - any other ref -> the unified addressing layer resolveTabAddress
 *     (T-number / label / project path).
 * by is the audit signature. Returns the unified outcome shape; the UI layer
 * renders by level.
 */
export async function setTabRole(
	deps: RoleOpDeps,
	targetRef: string,
	actionRaw: RoleAction | "clear",
	by: string,
	opts?: { force?: boolean },
): Promise<RoleChangeOutcome> {
	const action = normalizeRoleAction(actionRaw as string);
	let tabs = deps.listTabs();
	let record: TabRecord | undefined;
	let rowIdentity: string;
	if (targetRef === "self") {
		const row = rowBySessionId(tabs, deps.ownSessionId) as TabRecord | undefined;
		if (!row) {
			return {
				ok: false,
				level: "error",
				message:
					"Error: this session has no registry row (no identity was ever recorded for this sessionId) - " +
					"run session_start identity or open a managed tab first; the role was NOT changed.",
			};
		}
		record = row;
		rowIdentity = row.tabId ?? row.label ?? "?";
	} else {
		const addr = resolveTabAddress(targetRef, tabs as AddressableRow[]);
		if (!addr.ok) return { ok: false, level: "error", message: addr.error };
		record = addr.row as TabRecord;
		rowIdentity = addr.display;
	}
	// Excluded (/detach) windows are outside the management face. U4: exclusion
	// is judged on the resolved row's identity, not on a window string.
	if (deps.excludedByRow(record)) {
		return {
			ok: false,
			level: "error",
			message: `Error: ${rowIdentity} is excluded from management (/detach) — re-adopt it first (see /tabs for the current identity), then set its role.`,
		};
	}
	// "clear" is retired as a worker alias (the receipt shows worker; the caller
	// passes the normalized action); raw words other than pm | worker are
	// honestly refused here.
	if (!isRoleAction(actionRaw as string)) {
		return {
			ok: false,
			level: "error",
			message: `Error: role action takes pm | worker (got "${actionRaw}").`,
		};
	}
	// Idempotence pre-check: this session already PM and the target is pm ->
	// succeed idempotently, no demote branch. U4: "already PM" is TRUE only
	// when the row IS this session's (sessionId resolved above) - the receipt
	// can no longer lie (T8436 case).
	const idem = rolePmIdempotentCheck(action, resolveRole(record));
	if (idem) {
		return { ok: true, level: "info", message: idem };
	}
	// Self-role guard (2026-11-20 decision: promotion worker->pm allowed,
	// demotion pm->worker still self-forbidden so the session cannot disable its
	// own supervision). U4: self = the row resolved by THIS session's sessionId.
	const selfRow = rowBySessionId(tabs, deps.ownSessionId) as TabRecord | undefined;
	const isSelf = selfRow !== undefined && selfRow.tabId !== undefined && selfRow.tabId === (record.tabId ?? "");
	if (isSelf) {
		const beforeRole = resolveRole(record);
		const upgrade = action === "pm" && beforeRole === "worker";
		if (!upgrade) {
			return {
				ok: false,
				level: "error",
				message:
					"Error: cannot demote this session's own role (self-demote is self-defeating supervision; promote direction is allowed since 2026-11-20).",
			};
		}
	}
	// 一项目一管家硬约束（阶段一②）：升为管家 pm 遇同项目已有他活 PM → 硬拒绝；
	// --force 接管 = 旧 PM同动作降 worker（事件留痕，回执点名）。
	const demotedNotes: string[] = [];
	if (action === "pm") {
		const others = pmRolesToDemote(tabs, record.project, record.tabId);
		if (others.length > 0) {
			if (!opts?.force) {
				return {
					ok: false,
					level: "error",
					message:
						`Error: project ${record.project} already has a live PM-role tab: ` +
						others.map((t) => tabRef(t)).join(", ") +
						`. One project holds one PM role — re-run with --force to take over (the old PM role is demoted to worker in the same action).`,
				};
			}
			for (const old of others) {
				const patched = deps.patch(physicalKeyOf(old) ?? "", roleSetPatch("worker"));
				if (!patched) {
					return {
						ok: false,
						level: "error",
						message: `Error: could not demote existing PM role ${tabRef(old)} — it vanished between listing and patching; retry.`,
					};
				}
				emitEvent({
					type: "system",
					subtype: "role-set",
					tab: old.label,
					...(old.project ? { project: old.project } : {}),
					...(old.sessionId ? { sessionId: old.sessionId } : {}),
					...physicalKeyOf(old) ? { windowId: physicalKeyOf(old) } : {}, // event-layer record (protocol field, not presentation)
					action: "worker",
					from: { role: "pm" },
					to: { role: "worker" },
					by: `${by} --force takeover`,
				});
				demotedNotes.push(`force takeover: old PM role ${tabRef(old)} demoted to worker.`);
			}
		}
	}
	const notes: string[] = demotedNotes;
	const patch = roleSetPatch(action);
	// Write by the row's own tabId (U4: identity writes are sessionId/tabId
	// addressed; the physical key never routes a role write).
	const next = record.tabId ? deps.mutateByTabId(record.tabId, patch) : undefined;
	if (!next) {
		return {
			ok: false,
			level: "error",
			message: `Error: ${rowIdentity} vanished between listing and patching — try again.`,
		};
	}
	const before = resolveRole(record);
	const after = resolveRole(next);
	emitEvent({
		type: "system",
		subtype: "role-set",
		tab: record.label,
		...(record.project ? { project: record.project } : {}),
		...(record.sessionId ? { sessionId: record.sessionId } : {}),
		...(record.tabId ? { tabId: record.tabId } : {}),
		action,
		from: { role: before },
		to: { role: after },
		by,
	});
	return {
		ok: true,
		level: notes.length > 0 ? "warning" : "info",
		message:
			`role set to ${action} for ${tabRef(record)}: ${before} → ${after}. History: system(role-set) events, last-write-wins.` +
			(notes.length > 0 ? `\n${notes.join("\n")}` : ""),
	};
}
/**
 * 工人派遣硬拦截目标（补录五十四，2026-11-18 用户拍板，纯函数）：目标项目
 * （路径归一）存在任何活窗（未 released，含启发式管家——口径比 pmRolesToDemote
 * 更宽：有标记/无标记一概算活窗）→ tab_spawn 带任务书的工人派遣改道项目管家
 * （route / tab_message），保证一项目一管家。豁免（调用方判定，本函数不管）：
 * role:"pm" 建管家本身；项目无任何活窗（返回空数组即放行）。
 * role-rename 单（2026-12-02）：排除调用者自己（callerSessionId / sessionFile
 * uuid 段命中行不算 blocker）——否则调用者自己被列为目标项目活窗，造成自指死锁
 * （同项目内 PM 派工人时 callerIsProjectPm 未命中（如 worker 姿态）+ 自己是唯一
 * blocker → 拒绝自己派人）。
 */
export function workerSpawnBlockers(
	tabs: TabRecord[],
	project: string,
	callerSessionId?: string,
): TabRecord[] {
	// manifest leg 2: primary = declared identity equality; undeclared rows
	// fall back to sameRepo (gate-1 whitelist, taskbook item 5 shape - guard-20
	// coexistence is a repo-level concern, old hubs keep today's behavior).
	const targetId = projectOf(project);
	return tabs.filter(
		(t) => {
			if (t.releasedAt) return false;
			const inScope = targetId !== undefined && t.project !== undefined && projectOf(t.project) === targetId
				// gate-1 whitelist: undeclared-hub sameRepo fallback.
				|| targetId === undefined && sameRepo(t.project, project);
			return inScope &&
				!(
					callerSessionId &&
					(t.sessionId === callerSessionId ||
						(t.sessionFile?.includes(callerSessionId) ?? false))
				);
		},
	);
}

/**
 * 调用者本人即该项目活管家（补录五十四豁免，2026-11-19 用户拍板，纯函数；
 * guard-unify 腿 B 切表 = 门表 spawn-role 行）：管家本人派工人放行（章程第一条
 * 职责；否则 PM 一旦落地即无法派人，自指死锁）。
 * 判据 = 调用者活窗行（sessionHomeRow 单一出处）的 role==="pm"（行 when 条件）
 * ∧ 关系 ∈ 行 allow（OWN_PROJECT，sameRepo 归一）。行查询显式置 isSteward:false：
 * steward 无派遣豁免（现状特征化：判据一直只是「调用者 PM 行 ∧ 目标同仓」，
 * STEWARD_SCOPE 不得使 steward PM 跨项目派遣——设计正本 §7 不扩 steward 权）。
 */
export function callerIsProjectPm(
	tabs: TabRecord[],
	project: string,
	callerSessionId: string | undefined,
	env: Record<string, string | undefined> = process.env,
): boolean {
	if (!callerSessionId) return false;
	const row = sessionHomeRow(tabs, callerSessionId);
	if (!row || resolveRole(row) !== "pm") return false;
	const g = gate("spawn-role");
	if (!g) throw new Error("gate table missing spawn-role"); // 结构闸门保证可达
	const caller: Caller = { sessionId: callerSessionId, project: row.project, role: "pm", isSteward: false };
	if (g.when && !g.when(caller)) return false;
	return allows(g, relation(caller, pathTarget(project), {}, env));
}
