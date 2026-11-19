/**
 * 席位修复单③（2026-11-18）：席位判定优先级链 + /seat 工具。
 *
 * 优先级统一为「显式 /seat > 钉座 pinSeat > 启发式（qualifiesForPmSeat 同款）」；
 * /seat <windowId> pm|worker|clear：声明+修复+审计三职（写 registry 覆盖钉座、
 * last-write-wins 留历史、system(subtype=seat-set) 事件）；clear=回退启发式重判；
 * 对 /detach 排除窗不可用；本席不可自改席。看板行同步显示席来源（钉/显式/启发）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-seatcmd-state-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE_ROOT;
process.env.PI_PROJECT_SWITCHER_REGISTRY = join(STATE_ROOT, "tabs.json");

import { resolveSeat, seatHeuristic, seatSetPatch, openRegistry, type TabRecord } from "../domain/ownership.ts";
import { resolveRouteTarget, routeSeatEligible } from "../tools/route.ts";
import { renderBoard } from "../domain/board-core.ts";

const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "proj-a-abc123",
	project: "/proj/a",
	createdAt: "t",
	...over,
});

describe("优先级链：resolveSeat（显式 > 钉座 > 启发式）", () => {
	test("显式席最优先：覆盖钉座与启发式", () => {
		assert.deepEqual(resolveSeat({ seat: "worker", seatExplicit: "pm" }), { seat: "pm", source: "explicit" });
		assert.deepEqual(resolveSeat({ seatExplicit: "worker" }), { seat: "worker", source: "explicit" });
	});
	test("无显式 → 钉座（既有 set-if-absent 语义不变）", () => {
		assert.deepEqual(resolveSeat({ seat: "pm" }), { seat: "pm", source: "pinned" });
		assert.deepEqual(resolveSeat({ seat: "worker" }), { seat: "worker", source: "pinned" });
	});
	test("无显式无钉座 → 启发式（与 route 的 qualifiesForPmSeat 同一把尺）", () => {
		assert.equal(seatHeuristic("---- Dispatch contract: dispatched from x"), "worker");
		assert.equal(seatHeuristic("普通会话历史"), "pm");
		assert.deepEqual(resolveSeat({}), { seat: "pm", source: "heuristic" }, "读不到文件 = 干净常态");
		assert.deepEqual(resolveSeat({ sessionFile: "/s/x.jsonl" }, () => "[downlink from dispatcher /p] task"), {
			seat: "worker",
			source: "heuristic",
		});
	});
	test("seatSetPatch：set 覆盖 / clear 摘显式+清钉（补录五十七）", () => {
		assert.deepEqual(seatSetPatch("pm"), { seatExplicit: "pm" });
		assert.deepEqual(seatSetPatch("worker"), { seatExplicit: "worker" });
		assert.deepEqual(seatSetPatch("clear"), { seatExplicit: undefined, seat: undefined });
	});
});

describe("/seat 语义（registry 写点 + 事件 + 审计）", () => {
	test("显式席经统一尺进入 route 落点判定：worker 钉座被 /seat pm 修复后可路由", () => {
		const live = new Set(["@1"]);
		// 修复前：钉座 worker → route 拒（单①防线）
		const before = resolveRouteTarget([rec({ seat: "worker" })], "/proj/a", live);
		assert.equal(before.ok, false);
		// /seat @1 pm 修复后：显式席覆盖钉座 → 放行
		const fixed = rec({ seat: "worker", ...seatSetPatch("pm") });
		assert.ok(resolveRouteTarget([fixed], "/proj/a", live).ok);
		assert.ok(routeSeatEligible(fixed, () => ""), "统一尺判 pm");
		// 反向修复：pm 记录被显式降 worker → route 拒
		const demoted = rec({ seat: "pm", ...seatSetPatch("worker") });
		assert.equal(resolveRouteTarget([demoted], "/proj/a", live).ok, false);
	});
	test("clear 后回退启发式重判（钉座一并清，补录五十七）", () => {
		const cleared = { ...rec({ seat: "worker", seatExplicit: "pm" }), ...seatSetPatch("clear") };
		assert.equal(cleared.seatExplicit, undefined, "显式席摘除");
		assert.equal(cleared.seat, undefined, "钉座一并清");
		assert.deepEqual(resolveSeat(cleared), { seat: "pm", source: "heuristic" }, "clear = 回退启发式");
	});
	test("registry 写点 roundtrip：patch 显式席 → 读回 → 事件留痕 seat-set", () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-seatcmd-reg-"));
		try {
			const reg = openRegistry(join(dir, "tabs.json"));
			reg.upsert(rec({ windowId: "@7", label: "w7", seat: "worker" }));
			const patched = reg.patch("@7", seatSetPatch("pm"));
			assert.ok(patched?.seatExplicit === "pm" && patched.seat === "worker", "覆盖钉座不抹史");
			assert.deepEqual(resolveSeat(patched), { seat: "pm", source: "explicit" });
			// clear roundtrip
			const cleared = reg.patch("@7", seatSetPatch("clear"));
			assert.equal(cleared?.seatExplicit, undefined);
			assert.equal(cleared?.seat, undefined, "钉座一并清");
			assert.deepEqual(resolveSeat(cleared!), { seat: "pm", source: "heuristic" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("看板行席来源（显/钉/启发）", () => {
	test("来源列叠注：显席/钉席/启席", async () => {
		const KEY = "PI_PROJECT_SWITCHER_REGISTRY";
		const prev = process.env[KEY];
		const dir = mkdtempSync(join(tmpdir(), "pps-seatcmd-board-"));
		process.env[KEY] = join(dir, "tabs.json");
		try {
			const reg = openRegistry(join(dir, "tabs.json"));
			reg.upsert(rec({ windowId: "@e", label: "expl", seatExplicit: "pm" }));
			reg.upsert(rec({ windowId: "@p", label: "pinned", seat: "worker" }));
			reg.upsert(rec({ windowId: "@h", label: "heur", type: "auto-adopted" }));
			const { annotateRegistrySource } = await import("../board/board.ts");
			const annotated = annotateRegistrySource([
				{ label: "expl", project: "/proj/a", windowId: "@e" },
				{ label: "pinned", project: "/proj/a", windowId: "@p" },
				{ label: "heur", project: "/proj/a", windowId: "@h" },
			]) as { label: string; registrySeat?: { seat: string; source: string } }[];
			const src = (l: string) => annotated.find((r) => r.label === l)?.registrySeat;
			assert.deepEqual(src("expl"), { seat: "pm", source: "explicit" });
			assert.deepEqual(src("pinned"), { seat: "worker", source: "pinned" });
			assert.deepEqual(src("heur"), { seat: "pm", source: "heuristic" });
			// 渲染层标签
			const board = renderBoard(annotated as never, { collapse: false });
			assert.match(board, /显席/);
			assert.match(board, /钉席/);
			assert.match(board, /启席/);
		} finally {
			if (prev === undefined) delete process.env[KEY]; else process.env[KEY] = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("system(seat-set) 事件留痕", () => {
	test("emitEvent subtype=seat-set 落事件文件", async () => {
		const KEY = "PI_PROJECT_SWITCHER_STATE_ROOT";
		const prev = process.env[KEY];
		const dir = mkdtempSync(join(tmpdir(), "pps-seatcmd-evt-"));
		process.env[KEY] = dir;
		try {
			const { emitEvent } = await import("../core/events.ts");
			emitEvent({ type: "system", subtype: "seat-set", tab: "w7", windowId: "@7", action: "pm", by: "user:/seat" });
			let found = false;
			for (const d of readdirSync(join(dir, "events"))) {
				for (const l of readFileSync(join(dir, "events", d, "events.jsonl"), "utf8").split("\n")) {
					if (l.includes('"subtype":"seat-set"')) found = true;
				}
			}
			assert.ok(found, "system(seat-set) 事件在案");
		} finally {
			if (prev === undefined) delete process.env[KEY]; else process.env[KEY] = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
