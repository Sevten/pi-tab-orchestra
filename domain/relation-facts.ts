/**
 * relation-facts — 关系层事实缝的生产接线（guard-unify 腿 A 步骤⑤）。
 *
 * OWN_WORKER 以投递台账为源（设计正本 docs/DESIGN-GUARD-UNIFY.md §3.2）：
 * `dispatchedBy(callerSessionId, targetRow)` = 投递台账（domain/dispositions.ts
 * 同一数据源：STATE_ROOT/delivery-ledger/）里存在「调用者 sessionId 派遣 →
 * 目标 tab 行 sessionId」的记录——即「目标行 sessionId 有任一笔投递，其 origin
 * 台账文件归属调用者 sessionId」。
 *
 * **台账无记录 → fail-closed 不给 OWN_WORKER**（回落 OWN_PROJECT/FOREIGN）；
 * 台账读取失败同义（观察面自身静默降级，不因治理面失明误放）。
 *
 * 已知哨兵缺口（147 笔老缺口）本单不修；验收 = 不新增（PM 自家在跑派遣的
 * 台账记录完整由 tab_ledger 对账呈现）。
 *
 * 红线：纯读、零写路径、零 LLM；registry 格式零变更。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../core/events.ts";
import { openRegistry } from "./registry.ts";
import { resolveStateRoot, type DeliveryLedger } from "./dispositions.ts";
import type { RelationFacts, RowTarget } from "./relation.ts";

/** 单台账文件解析（坏文件跳过——坏文件 ≠ 账目丢失，哨兵面另行暴露）。 */
function parseLedgerFile(raw: string): DeliveryLedger | null {
	try {
		const parsed = JSON.parse(raw) as DeliveryLedger;
		if (parsed?.v !== 1 || !parsed.deliveries || typeof parsed.deliveries !== "object") return null;
		return parsed;
	} catch {
		return null;
	}
}

/**
 * 生产 facts：扫 delivery-ledger 目录，判断「caller → 目标行」派遣记录在场。
 * 判据 = 存在 `<callerSessionId>.json` 台账且其中任一条记录的 sessionId（目标
 * 投递 tab 会话 id）=== 目标行 sessionId。纯读；目录不可读/文件缺失 → false
 *（fail-closed）。进程级缓存一次目录清单（毫秒级文件读，调用点为工具边界，
 * 非热路径；派遣即时入账天然生效）。
 */
export function dispatchedByLedger(callerSessionId: string, target: RowTarget, stateRoot?: string): boolean {
	if (!callerSessionId || target.kind !== "row" || !target.sessionId) return false;
	const root = stateRoot ?? resolveStateRoot();
	const dir = join(root, "delivery-ledger");
	let raw: string;
	try {
		raw = readFileSync(join(dir, `${callerSessionId.replace(/[^A-Za-z0-9._-]+/g, "_")}.json`), "utf8");
	} catch {
		return false; // 台账无记录 = fail-closed（不给 OWN_WORKER）
	}
	const ledger = parseLedgerFile(raw);
	if (!ledger) return false;
	const tsid = target.sessionId.trim();
	if (!tsid) return false;
	return Object.values(ledger.deliveries).some((d) => typeof d?.sessionId === "string" && d.sessionId.trim() === tsid);
}

/** 组装生产 RelationFacts（消费点注入 relation()/rowRelation 用）。 */
export function productionFacts(stateRoot?: string): RelationFacts {
	return {
		dispatchedBy: (callerSessionId, target) => dispatchedByLedger(callerSessionId, target, stateRoot),
		// Event-source dispatch lineage (registry-project-truth steering,
		// 2026-12-08): a spawn event with originSessionId === caller whose
		// sessionId === the target row's sessionId. PRIMARY OWN_WORKER source -
		// spawn events are written at dispatch time (tools/spawn.ts), so
		// lineage is judgeable before any delivery; the ledger stays secondary.
		// Seat lineage (identity-key-closure deliverable 3): direct spawn-event
		// match first, then PM-SEAT resolution (PM reload keeps worker lineage).
		dispatchedByEvent: (callerSessionId, target) => dispatchedBySpawnEventWithSeatLineage(callerSessionId, target, stateRoot),
	};
}

/**
 * Spawn-event lineage (PRIMARY OWN_WORKER source): scan all project event
 * logs under the state root for a spawn event with originSessionId ===
 * callerSessionId and sessionId === the target row's sessionId. Pure read;
 * unreadable directories = false (fail-closed, ledger/fallbacks unaffected).
 */
export function dispatchedBySpawnEvent(callerSessionId: string, target: RowTarget, stateRoot?: string): boolean {
	if (!callerSessionId || target.kind !== "row" || !target.sessionId) return false;
	const tsid = target.sessionId.trim();
	if (!tsid) return false;
	const root = stateRoot ?? resolveStateRoot();
	const eventsDir = join(root, "events");
	let slugs: string[];
	try {
		slugs = readdirSync(eventsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
	} catch {
		return false; // events dir unreadable: fail-closed (no event lineage)
	}
	for (const slug of slugs) {
		for (const e of readEvents(join(eventsDir, slug))) {
			if (e.type !== "spawn") continue;
			if (typeof e.sessionId !== "string" || e.sessionId.trim() !== tsid) continue;
			const origin = (e as { originSessionId?: unknown }).originSessionId;
			if (typeof origin === "string" && origin.trim() === callerSessionId.trim()) return true;
		}
	}
	return false;
}


/* ------------------------------------------------------------------ */
/* Seat lineage (identity-key-closure deliverable 3, 2026-12-08)        */
/* ------------------------------------------------------------------ */

/**
 * Seat lineage (identity-key-closure deliverable 3): a worker's lineage is to
 * the PM ROLE SEAT, not to one sessionId. A PM session reload changes the PM's
 * sessionId while the spawn events it wrote still carry the OLD originSessionId
 * (observed: tab_history refused after PM reload). Fix: resolve the caller
 * through the registry PM seat — if the caller's sessionId does not match the
 * spawn-event origin directly, but the caller IS the current PM row of the
 * same project seat that the origin belonged to, lineage holds.
 *
 * Mechanism (event-sourced, no new mutable registry field):
 *  1. direct match first (originSessionId === caller) — unchanged fast path;
 *  2. otherwise resolve originSessionId -> project via the registry rows that
 *     existed at dispatch (row with sessionId === origin), then check whether
 *     the caller is the CURRENT unreleased role=pm row of that same project.
 *
 * Pure read; unreadable registry = false (fail-closed).
 */
export function dispatchedBySpawnEventWithSeatLineage(
	callerSessionId: string,
	target: RowTarget,
	stateRoot?: string,
): boolean {
	if (dispatchedBySpawnEvent(callerSessionId, target, stateRoot)) return true;
	if (!callerSessionId || target.kind !== "row" || !target.sessionId) return false;
	const tsid = target.sessionId.trim();
	if (!tsid) return false;
	const root = stateRoot ?? resolveStateRoot();
	const eventsDir = join(root, "events");
	// Collect the distinct origin session ids of spawn events pointing at the
	// target row (direct match already excluded).
	const origins = new Set<string>();
	let slugs: string[];
	try {
		slugs = readdirSync(eventsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
	} catch {
		return false;
	}
	for (const slug of slugs) {
		for (const e of readEvents(join(eventsDir, slug))) {
			if (e.type !== "spawn") continue;
			if (typeof e.sessionId !== "string" || e.sessionId.trim() !== tsid) continue;
			const origin = (e as { originSessionId?: unknown }).originSessionId;
			if (typeof origin === "string" && origin.trim()) origins.add(origin.trim());
		}
	}
	if (origins.size === 0) return false;
	// Seat resolution: each origin must have had a registry row (project known);
	// the caller must be the CURRENT PM of that same project seat.
	let rows: import("./registry.ts").TabRecord[] = [];
	try {
		// Registry source: explicit override, else the state-root tabs.json
		// (tests / per-state-root fixtures); fall back to the default path.
		rows = openRegistry(
			process.env["PI_TAB_ORCHESTRA_REGISTRY"] ?? join(root, "tabs.json"),
		).load();
	} catch {
		return false;
	}
	for (const origin of origins) {
		const originRow = rows.find((t) => {
			const sid = (t.sessionId ?? "").trim();
			if (sid === origin) return true;
			// sessionFile uuid segment derivation (identity-key-closure single):
			const derived = (t.sessionFile ?? "").match(/([0-9a-f-]{10,})\.jsonl$/)?.[1];
			return derived === origin;
		});
		if (!originRow?.project) continue;
		const seatProject = originRow.project;
		const callerIsCurrentPmOfSeat = rows.some((t) => {
			if (t.role !== "pm" || t.releasedAt) return false;
			if (t.project !== seatProject) return false;
			const sid = (t.sessionId ?? "").trim();
			return sid === callerSessionId.trim();
		});
		if (callerIsCurrentPmOfSeat) return true;
	}
	return false;
}
