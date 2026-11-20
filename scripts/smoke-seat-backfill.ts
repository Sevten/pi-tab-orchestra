/**
 * Smoke: 裸行收编与钉座回填（2026-11-20 拍板四项之①②③，纯机械、无 tmux）。
 *
 * 背景：2026-11-20 registry 清账事故（reconcile([]) 误清，40f7891 已修）留下批
 * `type:"auto-adopted"` 无 sessionId 无 seat 的裸行，seat 门禁按 sessionId 匹配
 * 失败 → 三张监督面同失。本冒烟守的是收编/回填/自认领解禁三条新路径的机械语义：
 *  1. backfillOwnIdentity：裸行自证回填 sessionId/sessionFile + 事件留痕；
 *  2. 已有 sessionId 的行绝不触碰（ownership 不变量）；
 *  3. backfillForSeatWrite：本窗回填放行 / 他窗缺身份如实拒；
 *  4. setTabSeat ownIdentity 注入：裸行钉座后门禁读点（pinnedSeatOf 口径按
 *     sessionId 匹配）立即可解析；
 *  5. 本席自认领解禁：升格放行、降格/clear 拒绝。
 * Run: npx tsx scripts/smoke-seat-backfill.ts
 */

import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE = mkdtempSync(join(tmpdir(), "pps-smoke-backfill-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE;
process.env.PI_PPS_EVENTS_PROJECT = "smoke-junk";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
	console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failed++;
};

async function main() {
	const { openRegistry, pinnedSeatOf } = await import("../domain/ownership.ts");
	type TabRecord = import("../domain/ownership.ts").TabRecord;
	const { backfillOwnIdentity, backfillForSeatWrite, emitBackfillEvent } = await import("../domain/seat-identity-backfill.ts");
	const { setTabSeat } = await import("../domain/seat-op.ts");
	const { readEvents, resolveEventsRoot } = await import("../core/events.ts");

	const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
		windowId: "@66",
		label: "pi-time-context-PM",
		project: "/opt/workspace/projects/pi-time-context",
		type: "auto-adopted",
		createdAt: "t",
		...over,
	});

	// 1) 裸行自证回填
	const dir1 = join(STATE, "bare");
	const reg1 = openRegistry(`${dir1}/tabs.json`);
	reg1.upsert(rec());
	const bf = backfillOwnIdentity(
		{
			registryLoad: () => reg1.load(),
			patch: (id, fields) => reg1.patch(id, fields),
			emit: (r, sid) => emitBackfillEvent(r, sid, "smoke", STATE),
		},
		{ sessionId: "sess-66", sessionFile: "/s/sess-66.jsonl", windowId: "@66" },
	);
	const row1 = reg1.load()[0]!;
	check("backfill: bare row adopted", bf.backfilled && row1.sessionId === "sess-66" && row1.sessionFile === "/s/sess-66.jsonl");
	check("backfill: project retained", row1.project === "/opt/workspace/projects/pi-time-context");
	const evRoot = readdirSync(join(STATE, "events"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
	const ev = evRoot.flatMap((slug) => readEvents(resolveEventsRoot(slug, STATE))).find((e) => (e as { subtype?: string }).subtype === "seat-identity-backfill");
	check("backfill: event trail written", Boolean(ev) && ev!.sessionId === "sess-66");

	// 2) 已有 sessionId 的行绝不触碰
	reg1.upsert(rec({ windowId: "@67", sessionId: "other", sessionFile: "/s/other.jsonl" }));
	const bf2 = backfillOwnIdentity(
		{ registryLoad: () => reg1.load(), patch: (id, fields) => reg1.patch(id, fields), emit: () => {} },
		{ sessionId: "sess-67", sessionFile: "/s/sess-67.jsonl", windowId: "@67" },
	);
	const row2 = reg1.load().find((t) => t.windowId === "@67")!;
	check("backfill: identified row untouched (ownership)", !bf2.backfilled && row2.sessionId === "other" && row2.sessionFile === "/s/other.jsonl");

	// 3) 钉座写点回填：本窗放行 / 他窗缺身份拒
	const reg3 = openRegistry(`${join(STATE, "seatwrite")}/tabs.json`);
	reg3.upsert(rec({ windowId: "@68", label: "pi-project-switcher-01a1f354", project: "/opt/workspace/projects/pi-project-switcher" }));
	const facts = { sessionId: "sess-68", sessionFile: "/s/sess-68.jsonl", windowId: "@68" };
	const bf3 = backfillForSeatWrite(
		{ registryLoad: () => reg3.load(), patch: (id, fields) => reg3.patch(id, fields), emit: () => {} },
		facts, "@68", "user:/seat",
	);
	check("seat-write backfill: own pane backfilled", bf3.backfilled);
	const reg4 = openRegistry(`${join(STATE, "seatwrite4")}/tabs.json`);
	reg4.upsert(rec({ windowId: "@70", label: "other-win" }));
	const bf4 = backfillForSeatWrite(
		{ registryLoad: () => reg4.load(), patch: (id, fields) => reg4.patch(id, fields), emit: () => {} },
		facts, "@70", "user:/seat",
	);
	check("seat-write backfill: other pane honestly refused", !bf4.backfilled && /无法锚定/.test(bf4.message));

	// 4) 裸行钉座后 seat 门禁读点立即可解析（pinnedSeatOf 按 sessionId 匹配）
	const reg5 = openRegistry(`${join(STATE, "gate")}/tabs.json`);
	reg5.upsert(rec({ windowId: "@66", label: "pi-time-context-PM", project: "/p/tc" }));
	const deps5 = {
		listTabs: () => reg5.load().filter((t) => t.windowId === "@66"),
		patch: (id: string, fields: Partial<TabRecord>) => reg5.patch(id, fields),
		currentWindowId: async () => "@66",
		excluded: () => false,
		readText: () => "",
		ownIdentity: { sessionId: "sess-66b", sessionFile: "/s/66b.jsonl", windowId: "@66" },
	};
	const out = await setTabSeat(deps5, "@66", "pm", "user:/seat");
	const row5 = reg5.load().find((t) => t.windowId === "@66")!;
	check("bare row pinned ok", out.ok && row5.seatExplicit === "pm" && row5.sessionId === "sess-66b");
	// 钉座读点 pinnedSeatOf 只读 seat 字段（钉座），seatExplicit 走优先级链 resolveSeat——
	// 两种读点都要能落到回填后的行（匹配键=sessionId）。
	const gateRow = reg5.load().find((t) => t.sessionId === "sess-66b")!;
	check("gate read: row matches by sessionId after backfill", Boolean(gateRow) && gateRow.seatExplicit === "pm");
	reg5.patch("@66", { seatExplicit: undefined, seat: "pm" });
	check("gate read: pinnedSeatOf('sess-66b') = pm", pinnedSeatOf(reg5.load(), "sess-66b") === "pm");

	// 5) 本席自认领解禁：升格放行 / 降格与 clear 拒绝
	const reg6 = openRegistry(`${join(STATE, "selfseat")}/tabs.json`);
	reg6.upsert(rec({ windowId: "@71", label: "self", seat: "worker" }));
	const up = await setTabSeat(
		{ listTabs: () => reg6.load().filter((t) => t.windowId === "@71"), patch: (id, f) => reg6.patch(id, f), currentWindowId: async () => "@71", excluded: () => false, readText: () => "" },
		"@71", "pm", "agent:tab_seat",
	);
	check("self-seat: promote allowed (worker→pm)", up.ok);
	reg6.patch("@71", { seatExplicit: undefined, seat: "pm" });
	const down = await setTabSeat(
		{ listTabs: () => reg6.load().filter((t) => t.windowId === "@71"), patch: (id, f) => reg6.patch(id, f), currentWindowId: async () => "@71", excluded: () => false, readText: () => "" },
		"@71", "worker", "agent:tab_seat",
	);
	const clr = await setTabSeat(
		{ listTabs: () => reg6.load().filter((t) => t.windowId === "@71"), patch: (id, f) => reg6.patch(id, f), currentWindowId: async () => "@71", excluded: () => false, readText: () => "" },
		"@71", "clear", "agent:tab_seat",
	);
	check("self-seat: demote refused", !down.ok && /own seat/.test(down.message));
	check("self-seat: clear refused", !clr.ok && /own seat/.test(clr.message));

	console.log(failed === 0 ? "\nPASS: smoke-seat-backfill 全部通过" : `\nFAIL: ${failed} 项未过`);
	process.exitCode = failed === 0 ? 0 : 1;
}

main().finally(() => rmSync(STATE, { recursive: true, force: true }));
