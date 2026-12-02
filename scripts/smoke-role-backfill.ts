/**
 * Smoke: 裸行收编与钉定角色回填（2026-11-20 拍板四项之①②③，纯机械、无 tmux）。
 *
 * 背景：2026-11-20 registry 清账事故（reconcile([]) 误清，40f7891 已修）留下批
 * `type:"auto-adopted"` 无 sessionId 无 role 的裸行，role 门禁按 sessionId 匹配
 * 失败 → 三张监督面同失。本冒烟守的是收编/回填/自认领解禁三条新路径的机械语义：
 *  1. backfillOwnIdentity：裸行自证回填 sessionId/sessionFile + 事件留痕；
 *  2. 已有 sessionId 的行绝不触碰（ownership 不变量）；
 *  3. backfillForRoleWrite：本窗回填放行 / 他窗缺身份如实拒；
 *  4. setTabRole ownIdentity 注入：裸行钉定角色后门禁读点（pinnedRoleOf 口径按
 *     sessionId 匹配）立即可解析；
 *  5. 本会话自认领解禁：升格放行、降格/clear 拒绝。
 * Run: npx tsx scripts/smoke-role-backfill.ts
 */

import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE = mkdtempSync(join(tmpdir(), "pps-smoke-backfill-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE;
process.env.PI_PPS_EVENTS_PROJECT = "smoke-junk";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
	console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failed++;
};

async function main() {
	const { openRegistry } = await import("../domain/registry.ts");
	const { pinnedRoleOf } = await import("../domain/role.ts");
	type TabRecord = import("../domain/registry.ts").TabRecord;
	const { backfillOwnIdentity, backfillForRoleWrite, emitBackfillEvent } = await import("../domain/role-identity-backfill.ts");
	const { setTabRole } = await import("../domain/role.ts");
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
	const ev = evRoot.flatMap((slug) => readEvents(resolveEventsRoot(slug, STATE))).find((e) => (e as { subtype?: string }).subtype === "role-identity-backfill");
	check("backfill: event trail written", Boolean(ev) && ev!.sessionId === "sess-66");

	// 2) 已有 sessionId 的行绝不触碰
	reg1.upsert(rec({ windowId: "@67", sessionId: "other", sessionFile: "/s/other.jsonl" }));
	const bf2 = backfillOwnIdentity(
		{ registryLoad: () => reg1.load(), patch: (id, fields) => reg1.patch(id, fields), emit: () => {} },
		{ sessionId: "sess-67", sessionFile: "/s/sess-67.jsonl", windowId: "@67" },
	);
	const row2 = reg1.load().find((t) => t.windowId === "@67")!;
	check("backfill: identified row untouched (ownership)", !bf2.backfilled && row2.sessionId === "other" && row2.sessionFile === "/s/other.jsonl");

	// 3) 钉定角色写点回填：本窗放行 / 他窗缺身份拒
	const reg3 = openRegistry(`${join(STATE, "rolewrite")}/tabs.json`);
	reg3.upsert(rec({ windowId: "@68", label: "pi-tab-orchestra-pm", project: "/opt/workspace/projects/pi-tab-orchestra" }));
	const facts = { sessionId: "sess-68", sessionFile: "/s/sess-68.jsonl", windowId: "@68" };
	const bf3 = backfillForRoleWrite(
		{ registryLoad: () => reg3.load(), patch: (id, fields) => reg3.patch(id, fields), emit: () => {} },
		facts, "@68", "user:/role",
	);
	check("role-write backfill: own pane backfilled", bf3.backfilled);
	const reg4 = openRegistry(`${join(STATE, "rolewrite4")}/tabs.json`);
	reg4.upsert(rec({ windowId: "@70", label: "other-win" }));
	const bf4 = backfillForRoleWrite(
		{ registryLoad: () => reg4.load(), patch: (id, fields) => reg4.patch(id, fields), emit: () => {} },
		facts, "@70", "user:/role",
	);
	check("role-write backfill: other pane honestly refused", !bf4.backfilled && /无法锚定/.test(bf4.message));

	// 4) 裸行钉定角色后 role 门禁读点立即可解析（pinnedRoleOf 按 sessionId 匹配）
	const reg5 = openRegistry(`${join(STATE, "gate")}/tabs.json`);
	reg5.upsert(rec({ windowId: "@66", label: "pi-time-context-PM", project: "/p/tc" }));
	const deps5 = {
		listTabs: () => reg5.load().filter((t) => t.windowId === "@66"),
		patch: (id: string, fields: Partial<TabRecord>) => reg5.patch(id, fields),
		currentWindowId: async () => "@66",
		excluded: () => false,
		ownIdentity: { sessionId: "sess-66b", sessionFile: "/s/66b.jsonl", windowId: "@66" },
	};
	const out = await setTabRole(deps5, "@66", "pm", "user:/role");
	const row5 = reg5.load().find((t) => t.windowId === "@66")!;
	check("bare row pinned ok", out.ok && row5.role === "pm" && row5.sessionId === "sess-66b");
	// 角色单字段化：单字段 role（pinnedRoleOf 读点同字段）——
	// 读点要能落到回填后的行（匹配键=sessionId）。
	const gateRow = reg5.load().find((t) => t.sessionId === "sess-66b")!;
	check("gate read: row matches by sessionId after backfill", Boolean(gateRow) && gateRow.role === "pm");
	check("gate read: pinnedRoleOf('sess-66b') = pm", pinnedRoleOf(reg5.load(), "sess-66b") === "pm");

	// 5) 本会话自认领解禁：升格放行 / 降格与 clear 拒绝
	const reg6 = openRegistry(`${join(STATE, "selfrole")}/tabs.json`);
	reg6.upsert(rec({ windowId: "@71", label: "self", role: "worker" }));
	const up = await setTabRole(
		{ listTabs: () => reg6.load().filter((t) => t.windowId === "@71"), patch: (id, f) => reg6.patch(id, f), currentWindowId: async () => "@71", excluded: () => false, readText: () => "" },
		"@71", "pm", "agent:tab_role",
	);
	check("self-role: promote allowed (worker→pm)", up.ok);
	reg6.patch("@71", { role: "pm" });
	const down = await setTabRole(
		{ listTabs: () => reg6.load().filter((t) => t.windowId === "@71"), patch: (id, f) => reg6.patch(id, f), currentWindowId: async () => "@71", excluded: () => false, readText: () => "" },
		"@71", "worker", "agent:tab_role",
	);
	const clr = await setTabRole(
		{ listTabs: () => reg6.load().filter((t) => t.windowId === "@71"), patch: (id, f) => reg6.patch(id, f), currentWindowId: async () => "@71", excluded: () => false, readText: () => "" },
		"@71", "clear", "agent:tab_role",
	);
	check("self-role: demote refused", !down.ok && /own role/.test(down.message));
	check("self-role: clear refused", !clr.ok && /own role/.test(clr.message));

	console.log(failed === 0 ? "\nPASS: smoke-role-backfill 全部通过" : `\nFAIL: ${failed} 项未过`);
	process.exitCode = failed === 0 ? 0 : 1;
}

main().finally(() => rmSync(STATE, { recursive: true, force: true }));
