/**
 * debug 开关单测（2026-11-11 拍板）：内部诊断默认静默，PI_PPS_DEBUG=1 才输出；
 * 诊断不得裸奔进用户窗口（骨架审计违规/GC 过程/env 告警统统一口）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEBUG_ENV_VAR, debugLog, debugLogger, isDebugEnabled } from "../core/debug.ts";

function capture(fn: () => void): string[] {
	const out: string[] = [];
	const orig = console.error;
	console.error = (...args: unknown[]) => {
		out.push(args.map(String).join(" "));
	};
	try {
		fn();
	} finally {
		console.error = orig;
	}
	return out;
}

test("debug：默认静默（未设 PI_PPS_DEBUG 时零输出）", () => {
	assert.equal(isDebugEnabled({}), false);
	assert.equal(isDebugEnabled({ [DEBUG_ENV_VAR]: "0" }), false);
	const out = capture(() => {
		debugLog("[pps]", "骨架审计未过", {});
		debugLogger("[pps reconcile]", {} as NodeJS.ProcessEnv)("x");
	});
	assert.deepEqual(out, []);
});

test("debug：PI_PPS_DEBUG=1 才输出（tag + 消息单行）", () => {
	assert.equal(isDebugEnabled({ [DEBUG_ENV_VAR]: "1" }), true);
	const out = capture(() => {
		debugLog("[pi-tab-orchestra]", "分拣违规：x", { [DEBUG_ENV_VAR]: "1" } as NodeJS.ProcessEnv);
		debugLogger("[pi-tab-orchestra reconcile]", { [DEBUG_ENV_VAR]: "1" } as NodeJS.ProcessEnv)("y");
	});
	assert.deepEqual(out, ["[pi-tab-orchestra] 分拣违规：x", "[pi-tab-orchestra reconcile] y"]);
});
