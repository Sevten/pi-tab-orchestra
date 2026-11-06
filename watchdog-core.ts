/**
 * watchdog-core — tab 异常 watchdog 的纯逻辑（BACKLOG.md 置顶节"tab 异常
 * 自愈回路"）。零 LLM、确定性；唯一写路径是投递 mailbox 唤醒邮件（运行器
 * 脚本做，本模块只判定）。
 *
 * 三类信号（优先零估算信号，报警=通知 origin 判断，不自动处置）：
 * ① 挂起未答 ask_user 超时——台账（board ledger）pendingQuestions>0 且
 *    事件时间超阈；origin 地址 = 台账文件名（即 origin sessionId）。
 * ② dispatched 但事件静默超阈——快照 dispatched=true 且 lastEventAt 超阈。
 * ③ 单命令运行超长——快照 currentTool.startedAt 超阈（新增字段；旧快照
 *    缺字段则信号不可得，跳过不误报）。
 *
 * 去重冷却：同 (origin, tab, 信号) 在冷却窗内只报一次（状态文件由运行器
 * 持久化、本模块纯更新）。
 */

/* ------------------------------------------------------------------ */
/* 阈值（env 可配，分钟）                                              */
/* ------------------------------------------------------------------ */

export interface WatchdogThresholds {
	/** ① 未答问题超时（分钟）。 */
	questionMin: number;
	/** ② dispatched 事件静默（分钟）。 */
	silentMin: number;
	/** ③ 单命令运行（分钟）。 */
	cmdMin: number;
	/** 冷却窗（分钟）：同信号重复告警的最小间隔。 */
	cooldownMin: number;
}

export function resolveThresholds(env: Record<string, string | undefined> = process.env): WatchdogThresholds {
	const num = (name: string, def: number): number => {
		const n = Number(env[name]);
		return Number.isFinite(n) && n > 0 ? n : def;
	};
	return {
		questionMin: num("PI_PPS_WD_QUESTION_MIN", 30),
		silentMin: num("PI_PPS_WD_SILENT_MIN", 45),
		cmdMin: num("PI_PPS_WD_CMD_MIN", 10),
		cooldownMin: num("PI_PPS_WD_COOLDOWN_MIN", 60),
	};
}

/* ------------------------------------------------------------------ */
/* 数据形状（结构化最小视图，兼容旧快照缺字段）                          */
/* ------------------------------------------------------------------ */

/** 台账记录的 watchdog 视图（board-core TabRecord 的子集）。 */
export interface LedgerTabView {
	label: string;
	project?: string;
	status?: string;
	lastAt?: string;
	pendingQuestions?: number;
}

/** 快照的 watchdog 视图（snapshot.ts StatusSnapshot 的子集）。 */
export interface SnapshotView {
	sessionId: string;
	label: string;
	project: string;
	dispatched: boolean;
	phase: string;
	lastEventAt?: string;
	/** 新增字段；旧快照缺失 → 信号③不可得，跳过。 */
	currentTool?: { tool: string; summary: string; startedAt: string };
}

export type SignalKind = "unanswered-question" | "silent" | "long-command";

export interface WatchSignal {
	kind: SignalKind;
	/** origin 会话 id（mailbox 地址）。 */
	originSessionId: string;
	/** tab 会话 id（快照来源才有；台账来源缺省则空串）。 */
	tabSessionId: string;
	/** tab 展示标签。 */
	tabLabel: string;
	tabProject: string;
	/** 人读细节（进唤醒邮件正文）。 */
	detail: string;
	/** 信号锚时间（ISO），冷却 key 的一部分语义上用 kind+tab 即可。 */
	at: string;
}

/* ------------------------------------------------------------------ */
/* 信号判定（纯函数）                                                  */
/* ------------------------------------------------------------------ */

const ageMin = (at: string | undefined, now: number): number => {
	const t = Date.parse(at ?? "");
	if (!Number.isFinite(t)) return NaN;
	return (now - t) / 60000;
};

/**
 * 扫描一份台账（origin 视角）+ 本机全部快照，产出当前应告警的信号（未做
 * 冷却过滤——那是有状态的，见 pruneAndFilter）。
 */
export function evaluateSignals(
	ledgers: { originSessionId: string; updatedAt: string; tabs: Record<string, LedgerTabView> }[],
	snapshots: SnapshotView[],
	th: WatchdogThresholds,
	now: number,
): WatchSignal[] {
	const out: WatchSignal[] = [];

	// ① 挂起未答 ask_user（台账：origin 地址现成）
	for (const ledger of ledgers) {
		for (const tab of Object.values(ledger.tabs)) {
			if (!tab.pendingQuestions || tab.pendingQuestions <= 0) continue;
			if (tab.status === "exited") continue; // 自退 tab 的问题已撤销（bug② 同源语义）
			const age = ageMin(tab.lastAt ?? ledger.updatedAt, now);
			if (!Number.isFinite(age) || age < th.questionMin) continue;
			out.push({
				kind: "unanswered-question",
				originSessionId: ledger.originSessionId,
				tabSessionId: "",
				tabLabel: tab.label,
				tabProject: tab.project ?? "?",
				detail: `${tab.label} 有 ${tab.pendingQuestions} 条挂起未答的 ask_user 已超 ${Math.round(age)} 分钟（阈值 ${th.questionMin}），用户可能不在场`,
				at: tab.lastAt ?? ledger.updatedAt,
			});
		}
	}

	// ②③ 快照信号
	for (const snap of snapshots) {
		if (!snap.dispatched) continue;
		const silentAge = ageMin(snap.lastEventAt, now);
		// ② 事件静默：无回执/无自退/状态无变化
		if (Number.isFinite(silentAge) && silentAge >= th.silentMin) {
			out.push({
				kind: "silent",
				originSessionId: "",
				tabSessionId: snap.sessionId,
				tabLabel: snap.label,
				tabProject: snap.project,
				detail: `${snap.label} (${snap.project}) 已 dispatched 但 ${Math.round(silentAge)} 分钟无任何事件（阈值 ${th.silentMin}；phase=${snap.phase}）`,
				at: snap.lastEventAt ?? "",
			});
		}
		// ③ 单命令超长：仅新快照有 currentTool；旧快照缺字段 → 信号不可得，跳过
		const startedAt = snap.currentTool?.startedAt;
		if (startedAt) {
			const runAge = ageMin(startedAt, now);
			if (Number.isFinite(runAge) && runAge >= th.cmdMin) {
				out.push({
					kind: "long-command",
					originSessionId: "",
					tabSessionId: snap.sessionId,
					tabLabel: snap.label,
					tabProject: snap.project,
					detail: `${snap.label} (${snap.project}) 单命令 ${snap.currentTool?.tool} 已运行 ${Math.round(runAge)} 分钟超阈（${th.cmdMin}）：${snap.currentTool?.summary ?? ""}`,
					at: startedAt,
				});
			}
		}
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* 冷却去重（状态纯更新）                                              */
/* ------------------------------------------------------------------ */

export interface WatchdogState {
	/** key = `${kind}:${originSessionId}:${tabSessionId || tabLabel}` → 上次告警时间。 */
	lastAlertAt: Record<string, string>;
}

export function emptyWatchdogState(): WatchdogState {
	return { lastAlertAt: {} };
}

export function signalKey(s: WatchSignal): string {
	return `${s.kind}:${s.originSessionId}:${s.tabSessionId || s.tabLabel}`;
}

/** 冷却过滤 + 状态更新（返回本次应投递的信号与更新后的状态）。 */
export function pruneAndFilter(
	state: WatchdogState,
	signals: WatchSignal[],
	cooldownMs: number,
	now: number,
): { alerts: WatchSignal[]; state: WatchdogState } {
	const alerts: WatchSignal[] = [];
	const next: WatchdogState = { lastAlertAt: { ...state.lastAlertAt } };
	for (const s of signals) {
		const key = signalKey(s);
		const last = Date.parse(next.lastAlertAt[key] ?? "");
		if (Number.isFinite(last) && now - last < cooldownMs) continue;
		next.lastAlertAt[key] = new Date(now).toISOString();
		alerts.push(s);
	}
	return { alerts, state: next };
}

/* ------------------------------------------------------------------ */
/* origin 地址解析 + 唤醒邮件文案                                       */
/* ------------------------------------------------------------------ */

/**
 * 从 tab 会话条目（JSONL 解析结果）找最近一次派遣 enter 面包屑的 origin。
 * 无面包屑（非派遣 tab）→ null，不告警（正常 tab 零打扰）。
 */
export function findOriginInEntries(entries: unknown[]): { originSessionId: string; at: string } | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as { type?: string; customType?: string; data?: { from?: { sessionId?: string }; at?: string } };
		if (e?.type === "custom" && e.customType === "project-switch-enter") {
			const sid = e.data?.from?.sessionId;
			if (typeof sid === "string" && sid) {
				return { originSessionId: sid, at: typeof e.data?.at === "string" ? e.data.at : "" };
			}
		}
	}
	return null;
}

/** 唤醒邮件正文（经既有 mailbox 管道注入为 followUp，origin 收到即起回合）。 */
export function formatAlert(originProject: string, signals: WatchSignal[]): string {
	const lines = signals.map((s) => `- [${s.kind}] ${s.detail}`);
	return [
		`[watchdog] ${originProject} 的 tab 出现 ${signals.length} 个异常信号（确定性轮询，未做任何处置，请判断）：`,
		...lines,
	].join("\n");
}
