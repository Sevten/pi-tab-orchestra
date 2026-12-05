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
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
	};
}

