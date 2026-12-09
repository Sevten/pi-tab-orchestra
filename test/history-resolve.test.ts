/**
 * history-resolve 单测（补录二十二①③）：tmux 无关的会话文件定位。
 * 全部走临时目录，纯只读语义验证。
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import {
	allEventsRoots,
	labelsFromEventsRoots,
	resolveHistoryTarget,
	sessionFileCandidates,
} from "../domain/history-resolve.ts";

function tmpState() {
	const root = mkdtempSync(join(tmpdir(), "pps-histresolve-"));
	const sessionsRoot = join(root, "sessions");
	const eventsDir = join(root, "events");
	mkdirSync(join(sessionsRoot, "--opt-workspace-demo--"), { recursive: true });
	mkdirSync(join(eventsDir, "demo"), { recursive: true });
	return { root, sessionsRoot, eventsDir, eventsRoot: join(eventsDir, "demo") };
}

const SID = "0abc1234-0000-7000-8000-000000000001";

function writeSessionFile(root: string, name: string, body = '{"type":"session"}\n') {
	writeFileSync(join(root, "--opt-workspace-demo--", name), body);
}

function ev(type: string, extra: Record<string, unknown>) {
	return (
		JSON.stringify({ v: 1, id: `id-${Math.random()}`, at: "2026-11-10T00:00:00Z", type, ...extra }) + "\n"
	);
}

test("sessionFileCandidates 按 _<sessionId>.jsonl 后缀命中唯一文件", () => {
	const { root, sessionsRoot } = tmpState();
	writeSessionFile(sessionsRoot, `2026-11-10T01-02-03-456Z_${SID}.jsonl`);
	writeSessionFile(sessionsRoot, `2026-11-10T01-02-03-456Z_otherid.jsonl`);
	const cands = sessionFileCandidates(sessionsRoot, SID);
	assert.equal(cands.length, 1);
	assert.ok(cands[0].endsWith(`_${SID}.jsonl`));
	assert.ok(root); // root unused, keep tmp alive
});

test("sessionId 直查：registry 命中优先，否则扫会话根；缺文件显式报错", () => {
	const { sessionsRoot } = tmpState();
	// registry 命中
	const reg = [{ windowId: "@9", label: "demo-1", sessionFile: `/x/y_${SID}.jsonl`, sessionId: SID }];
	const r1 = resolveHistoryTarget({ sessionId: SID }, { registryTabs: reg, sessionsRoot });
	assert.ok(!("error" in r1));
	assert.equal(r1.sessionFile, "/x/y_" + SID + ".jsonl");
	// 扫会话根
	const st = tmpState();
	writeSessionFile(st.sessionsRoot, `2026-11-10T01-02-03-456Z_${SID}.jsonl`);
	const r2 = resolveHistoryTarget({ sessionId: SID }, { registryTabs: [], sessionsRoot: st.sessionsRoot });
	assert.ok(!("error" in r2));
	assert.equal(r2.via, "session-id");
	// 缺文件 → 显式报错
	const r3 = resolveHistoryTarget({ sessionId: "ffff-missing" }, { registryTabs: [], sessionsRoot });
	assert.ok("error" in r3);
	assert.match(r3.error, /no session file/);
});

test("label：registry 精确→前缀；事件日志兜底（已自退 tab）；歧义显式报错", () => {
	const st = tmpState();
	// registry 前缀唯一
	const reg = [{ windowId: "@3", label: "api-abc", sessionFile: "/f/api-abc.jsonl" }];
	const r1 = resolveHistoryTarget({ label: "api-" }, { registryTabs: reg, sessionsRoot: st.sessionsRoot });
	assert.ok(!("error" in r1));
	assert.equal(r1.label, "api-abc");
	// 歧义
	const reg2 = [
		{ windowId: "@3", label: "api-abc", sessionFile: "/f/a.jsonl" },
		{ windowId: "@4", label: "api-def", sessionFile: "/f/b.jsonl" },
	];
	const r2 = resolveHistoryTarget({ label: "api-" }, { registryTabs: reg2, sessionsRoot: st.sessionsRoot });
	assert.ok("error" in r2);
	assert.match(r2.error, /ambiguous/);
	// 事件日志兜底：registry 已清（自退），写一条 spawn + 一条 exit 事件
	writeFileSync(
		join(st.eventsRoot, "events.jsonl"),
		ev("spawn", { tab: "gone-tab", sessionId: SID, project: "demo" }) +
			ev("exit", { tab: "gone-tab", sessionId: SID }),
	);
	writeSessionFile(st.sessionsRoot, `2026-11-10T01-02-03-456Z_${SID}.jsonl`);
	const r3 = resolveHistoryTarget(
		{ label: "gone-tab" },
		{ registryTabs: [], sessionsRoot: st.sessionsRoot, eventsRoots: [st.eventsRoot] },
	);
	assert.ok(!("error" in r3));
	assert.equal(r3.via, "events-label");
	assert.equal(r3.sessionId, SID);
	// 前缀歧义（事件日志两条同前缀）→ 显式报错
	writeFileSync(
		join(st.eventsRoot, "events.jsonl"),
		ev("spawn", { tab: "gone-tab", sessionId: SID }) + ev("spawn", { tab: "gone-tab2", sessionId: "x" }),
	);
	const r4 = resolveHistoryTarget(
		{ label: "gone-" },
		{ registryTabs: [], sessionsRoot: st.sessionsRoot, eventsRoots: [st.eventsRoot] },
	);
	assert.ok("error" in r4);
	assert.match(r4.error, /ambiguous/);
});

test("labelsFromEventsRoots：坏行跳过、取每 label 最新；windowId 无命中显式报错", () => {
	const st = tmpState();
	writeFileSync(
		join(st.eventsRoot, "events.jsonl"),
		ev("spawn", { tab: "t1", sessionId: "s-old", at: "2026-11-09T00:00:00Z" }) +
			"{broken json\n" +
			ev("deliver", { tab: "t1", sessionId: "s-new", at: "2026-11-10T00:00:00Z" }),
	);
	const map = labelsFromEventsRoots([st.eventsRoot]);
	assert.equal(map.get("t1")?.sessionId, "s-new");
	assert.equal(allEventsRoots(st.root).length, 1);
	// gate 2 leg 2 C: HistoryTarget no longer accepts window ids; label/sessionId fallback
	const r = resolveHistoryTarget({ label: "@42" }, { registryTabs: [], sessionsRoot: st.sessionsRoot });
	assert.ok("error" in r);
});

test("无任何标识符 → 显式报错；坏事件行不产生假 label", () => {
	const st = tmpState();
	const r = resolveHistoryTarget({}, { registryTabs: [], sessionsRoot: st.sessionsRoot });
	assert.ok("error" in r);
	writeFileSync(join(st.eventsRoot, "events.jsonl"), "{corrupt\n");
	assert.equal(labelsFromEventsRoots([st.eventsRoot]).size, 0);
});
