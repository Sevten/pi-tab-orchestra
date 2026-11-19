/**
 * 单 1（P0）回归：投递事件静默丢失的根因治理。
 *
 * 覆盖调度方验收四条：
 *  1. 事件写失败**可观测**（固定根 degraded 记录，含失败原因与目标 slug）；
 *  2. 事件根**显式**（project 显式 / registry 解析；不再靠 cwd 猜）；
 *  3. **对账**能发现「账本有 id、事件里没有」并落 reconcile 事件、可计数回报；
 *  4. 孤儿投递（origin 不在注册表/非本会话）**立即转死信**，不粘住；
 *  6. 唤醒判据**结构化**（wake=true / system.subtype=urge），不依赖正文子串。
 */

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { emitEvent, readEmitFailures, readEvents } from "../core/events.ts";
import {
	deliveryReconcileLine,
	missingDeliveryEvents,
	reconcileDeliveryEvents,
} from "../delivery/delivery-reconcile.ts";
import { sweepOrphanDeliveries, wantsWake, type Mail } from "../delivery/mailbox.ts";

const roots: string[] = [];
function tmpRoot(): string {
	const r = mkdtempSync(join(tmpdir(), "pps-dloss-"));
	roots.push(r);
	return r;
}
after(() => {
	for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("单 1 必修 1：事件写失败必须可观测", () => {
	it("目标根不可写 → degraded 记录含原因与目标 slug（不再空 catch 吞掉）", () => {
		const root = tmpRoot();
		// 把 events/<slug> 造成一个**文件**：mkdir 必失败 → appendEvent 抛错
		mkdirSync(join(root, "events"), { recursive: true });
		writeFileSync(join(root, "events", "ghost-proj"), "not a dir");

		emitEvent({ type: "deliver", tab: "t1", deliveryId: "d1", project: "ghost-proj" }, { stateRoot: root });

		const fails = readEmitFailures(root);
		assert.equal(fails.length, 1, "失败必须留下记录");
		assert.equal(fails[0]!.eventType, "deliver");
		assert.equal(fails[0]!.targetSlug, "ghost-proj", "记录目标 slug（找得到丢在哪）");
		assert.equal(fails[0]!.tab, "t1");
		assert.equal(fails[0]!.deliveryId, "d1");
		assert.ok(fails[0]!.reason.length > 0, "记录失败原因");
		assert.ok(existsSync(join(root, "degraded", "emit-failures.jsonl")), "固定根落盘（跨进程可查）");
	});

	it("写成功时不留 degraded 记录（不虚报）", () => {
		const root = tmpRoot();
		emitEvent({ type: "deliver", tab: "t1", project: "ok-proj" }, { stateRoot: root });
		assert.equal(readEmitFailures(root).length, 0);
	});
});

describe("单 1 必修 2：事件根显式（不靠 cwd 推断）", () => {
	it("显式 project → 落在该项目的 slug 下，事件体带 project", () => {
		const root = tmpRoot();
		emitEvent({ type: "deliver", tab: "tab-a", deliveryId: "d9", project: "/opt/workspace/projects/demo-app" }, { stateRoot: root });
		const evs = readEvents(join(root, "events", "demo-app"));
		assert.equal(evs.length, 1);
		assert.equal(evs[0]!.project, "demo-app", "上行事件自带项目来源");
	});

	it("缺 project 时用注册表（tabs.json）按 tab 解析，不猜 cwd", () => {
		const root = tmpRoot();
		writeFileSync(
			join(root, "tabs.json"),
			JSON.stringify({ tabs: [{ windowId: "@1", label: "tab-b", project: "/srv/work/beacon" }] }),
		);
		emitEvent({ type: "deliver", tab: "tab-b", deliveryId: "d10" }, { stateRoot: root });
		assert.equal(readEvents(join(root, "events", "beacon")).length, 1, "按注册表项目落盘");
		assert.equal(existsSync(join(root, "events", "code")), false, "不得落进 cwd 同名 slug");
	});
});

describe("单 1 必修 3：对账发现「账有事件无」", () => {
	it("纯函数：账本 id 不在事件集合 → 报缺失；voided 记录不算", () => {
		const missing = missingDeliveryEvents(
			[
				{ id: "a", tab: "t1", kind: "结论", settledAt: "2026-11-11T01:00:00Z" },
				{ id: "b", tab: "t1", kind: "结论", settledAt: "2026-11-11T02:00:00Z" },
				{ id: "v", tab: "t1", kind: "系统通知", settledAt: "2026-11-11T03:00:00Z", voided: { at: "x", reason: "y" } },
			],
			["a"],
		);
		assert.deepEqual(missing.map((m) => m.id), ["b"], "只有 b 缺事件；voided 不算");
	});

	it("读盘对账：发 reconcile 事件 + 可计数回报 + 同 id 只报一次", () => {
		const root = tmpRoot();
		mkdirSync(join(root, "delivery-ledger"), { recursive: true });
		writeFileSync(
			join(root, "delivery-ledger", "origin-1.json"),
			JSON.stringify({
				v: 1,
				updatedAt: "2026-11-11T09:00:00Z",
				deliveries: {
					"lost-1": { id: "lost-1", tab: "tab-x", sessionId: "s1", kind: "结论", settledAt: "2026-11-11T08:00:00Z", disposition: "待处置", history: [] },
					"kept-1": { id: "kept-1", tab: "tab-x", sessionId: "s1", kind: "结论", settledAt: "2026-11-11T08:05:00Z", disposition: "待处置", history: [] },
				},
			}),
		);
		// reconcile 事件也要「显式项目」：tab-x 在注册表里 → 落在 demo 项目日志
		writeFileSync(
			join(root, "tabs.json"),
			JSON.stringify({ tabs: [{ windowId: "@1", label: "tab-x", project: "/srv/demo" }] }),
		);
		mkdirSync(join(root, "events", "demo"), { recursive: true });
		writeFileSync(
			join(root, "events", "demo", "events.jsonl"),
			JSON.stringify({ v: 1, id: "e1", at: "2026-11-11T08:05:01Z", type: "deliver", tab: "tab-x", deliveryId: "kept-1", kind: "结论" }) + "\n",
		);

		const first = reconcileDeliveryEvents({ stateRoot: root, now: "2026-11-11T09:10:00Z" });
		assert.equal(first.missing.length, 1, "检出 1 条缺失");
		assert.equal(first.missing[0]!.id, "lost-1");
		assert.equal(first.reported, 1, "本轮补报 1 条");
		const line = deliveryReconcileLine(first);
		assert.match(line ?? "", /1 条投递缺事件/);
		assert.match(line ?? "", /tab-x/, "点名哪个 tab");
		// reconcile 事件已落盘，字段完整
		const all = readEvents(join(root, "events", "demo"));
		const rec = all.filter((e) => e.type === "reconcile");
		assert.equal(rec.length, 1);
		assert.equal(rec[0]!.deliveryId, "lost-1");
		assert.equal(rec[0]!.reason, "delivery-event-missing");
		assert.equal(rec[0]!.tab, "tab-x");

		const second = reconcileDeliveryEvents({ stateRoot: root, now: "2026-11-11T09:20:00Z" });
		assert.equal(second.missing.length, 1, "缺口仍在（未补事件）");
		assert.equal(second.reported, 0, "同 id 不重复报（去重文件）");
		assert.equal(readEvents(join(root, "events", "demo")).filter((e) => e.type === "reconcile").length, 1);
	});

	it("无缺口 → 不刷行、不落事件", () => {
		const root = tmpRoot();
		const r = reconcileDeliveryEvents({ stateRoot: root });
		assert.equal(r.missing.length, 0);
		assert.equal(deliveryReconcileLine(r), undefined);
	});
});

describe("单 1 必修 4：孤儿投递立即转死信", () => {
	const mail = (id: string, origin: string): Mail =>
		({
			id,
			kind: "delivery",
			originSessionId: origin,
			from: { label: "tab-z", project: "demo" },
			delivery: { kind: "结论", text: "hi", tabSessionId: "s-z" },
			at: "2026-11-11T09:00:00Z",
		}) as Mail;

	it("origin 不在已知集合 → 搬到 dead-letter 并打 voided；已知 origin 不动", () => {
		const dir = tmpRoot();
		const now = 1_800_000_000_000;
		// 文件名仿 writeMail 命名（中段 = 落地毫秒），落地远早于 now → 超宽限窗
		writeFileSync(join(dir, "deadorigin-1799999940000-aaaa1111.json"), JSON.stringify(mail("orphan", "dead-origin")));
		writeFileSync(join(dir, "liveorigin-1799999940000-bbbb2222.json"), JSON.stringify(mail("live", "live-origin")));
		const voided: Mail[] = [];
		const swept = sweepOrphanDeliveries(dir, ["live-origin"], (m) => voided.push(m), now);
		assert.equal(swept.length, 1);
		assert.equal(swept[0]!.id, "orphan");
		assert.equal(swept[0]!.voided?.reason, "unknown-origin");
		assert.equal(voided.length, 1, "回调供调用方落 void 事件");
		assert.equal(existsSync(join(dir, "deadorigin-1799999940000-aaaa1111.json")), false, "不再粘在邮箱里");
		assert.ok(existsSync(join(dir, "dead-letter", "deadorigin-1799999940000-aaaa1111.json")), "死信目录留证");
		assert.ok(existsSync(join(dir, "liveorigin-1799999940000-bbbb2222.json")), "已知 origin 的投递不受影响");
	});

	it("已作废的投递不重复清收（幂等）", () => {
		const dir = tmpRoot();
		const m = mail("orphan2", "dead-origin");
		writeFileSync(join(dir, "deadorigin-1799999940000-cccc3333.json"), JSON.stringify({ ...m, voided: { at: "x", reason: "unknown-origin" } }));
		assert.equal(sweepOrphanDeliveries(dir, ["live-origin"], undefined, 1_800_000_000_000).length, 0);
	});

	it("排查单补道 · 宽限期：落地不足 SWEEP_GRACE_MS 的未知 origin 信不作废（跨进程误杀防线）", () => {
		const dir = tmpRoot();
		const now = 1_800_000_000_000;
		// writeMail 命名 `${sanitizeId(origin)}-${now}-${hex4}`：中段 = 落地毫秒
		const fresh = `deadorigin-${now - 5_000}-aaaa1111.json`;
		const aged = `deadorigin-${now - 60_000}-bbbb2222.json`;
		writeFileSync(join(dir, fresh), JSON.stringify(mail("fresh", "dead-origin")));
		writeFileSync(join(dir, aged), JSON.stringify(mail("aged", "dead-origin")));
		const swept = sweepOrphanDeliveries(dir, [], undefined, now);
		assert.deepEqual(swept.map((m) => m.id), ["aged"], "新信受宽限窗保护，老信照常清收");
		assert.ok(existsSync(join(dir, fresh)), "新信仍在邮箱等待真正的收件 origin 轮询取信");
	});
});

describe("单 1 必修 6：唤醒判据结构化（不靠正文子串）", () => {
	const base = {
		id: "m1",
		kind: "delivery",
		originSessionId: "o1",
		from: { label: "watchdog", project: "pps-watchdog" },
		at: "2026-11-11T09:00:00Z",
	} as const;

	it("system.subtype=urge → 要求唤醒（自由布尔 wake 已删，2026-11-12 紧急唤醒通道落地）", () => {
		// wake=true 已不再是唤醒入口：Mail 无此字段，发方唤醒只能走 tab_urgent
		// （kind:"urgent" 封闭理由码通道，收侧不经 wantsWake——直接唤醒+落事件）。
		assert.equal(wantsWake(base as Mail), false);
		assert.equal(
			wantsWake({ ...base, delivery: { kind: "系统通知", text: "x", tabSessionId: "", system: { type: "watchdog", subtype: "urge" } } } as Mail),
			true,
		);
	});

	it("正文里出现催办字样但无结构化字段 → 不要求唤醒（子串不再参与判定）", () => {
		assert.equal(
			wantsWake({ ...base, delivery: { kind: "系统通知", text: "[watchdog·催办] tab 已等待 40 分钟", tabSessionId: "" } } as Mail),
			false,
		);
	});
});

describe("单 1 验收补充：新代码下连续交付 3 次 → 台账/事件/看板三处计数一致", () => {
	it("3 次交付：看板 待处置 3 = 投影未处置 3 = 账实缺口 0；ack 一封后三处同步降为 2", async () => {
		const root = tmpRoot();
		process.env.PI_PROJECT_SWITCHER_STATE_ROOT = root;
		process.env.PI_PPS_EVENTS_PROJECT = "consistency-proj";
		try {
			// 三次真实写入路径（emitEvent = deliver 落事件；台账侧由事件投影/叠加回放）
			for (const id of ["cd-1", "cd-2", "cd-3"]) {
				emitEvent(
					{ type: "deliver", tab: "tab-c", sessionId: "s-c", deliveryId: id, kind: "结论", project: "consistency-proj", summary: `第 ${id} 封` },
					{ stateRoot: root },
				);
			}
			const [{ collectRecords }, { readProjection, projectionRowFor }, { loadMergedDeliveryLedger }] = await Promise.all([
				import("../board/board.ts"),
				import("../domain/projection.ts"),
				import("../domain/dispositions.ts"),
			]);
			const boardCount = (): number =>
				collectRecords([], "origin-consistency", { available: false, windowIdByLabel: new Map(), aliveWindowIds: new Set() })
					.records.find((r) => r.label === "tab-c")?.counts?.inCount ?? 0;
			const unackedCount = (): number => { const p: any = readProjection(); return p.degraded ? -1 : projectionRowFor(p, { label: "tab-c" })?.unacked.size ?? 0; };
			const missing = (): number => {
				const ids = new Set<string>();
				for (const e of readEvents(join(root, "events", "consistency-proj"))) {
					if (e.type === "deliver" || e.type === "system") {
						const id = typeof e.deliveryId === "string" ? e.deliveryId : undefined;
						if (id) ids.add(id);
					}
				}
				return missingDeliveryEvents(Object.values(loadMergedDeliveryLedger("origin-consistency", root).deliveries), ids).length;
			};
			assert.equal(boardCount(), 3, "看板：待处置 3");
			assert.equal(unackedCount(), 3, "投影：未处置 3");
			assert.equal(missing(), 0, "账实缺口 0（三处一致）");

			// 处置一封（ack 事件即账目）→ 三处同步 2，缺口仍 0
			emitEvent({ type: "ack", tab: "tab-c", deliveryId: "cd-1", disposition: "已交付", project: "consistency-proj" }, { stateRoot: root });
			assert.equal(boardCount(), 2, "看板：待处置 2");
			assert.equal(unackedCount(), 2, "投影：未处置 2");
			assert.equal(missing(), 0, "缺口仍 0（ack 不制造缺口）");
		} finally {
			delete process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
			delete process.env.PI_PPS_EVENTS_PROJECT;
		}
	});
});
