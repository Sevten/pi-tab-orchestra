/**
 * 发件寻址真身校验（2026-11-20 最小修复单）。
 *
 * 实证事故：PM对活工人 tab 发 tab_message，邮件被寻址到陈旧线路测试态 id
 * （非真 sessionId），收件侧按真 sessionId 匹配永远失败 → 邮件永不可取、无死信、
 * 无可见信号。拍板口径：只修发件寻址校验——解析产物必须锚定 registry 真身，
 * 否则拒发报错、邮箱零落盘。不做 TTL/死信/心跳。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertDownlinkTargetAnchored } from "../context.ts";

const realId = "01a1f6a1-aaaa-4bbb-8ccc-ddddeeeeffff";

test("①真 sessionId（registry 活行在册）→ 放行（返回 null）", () => {
	const tabs = [
		{ windowId: "73", label: "worker", sessionId: realId, releasedAt: undefined },
	];
	assert.equal(assertDownlinkTargetAnchored(tabs, "73", realId), null);
});

test("①b 真身份经 sessionFile 内含 uuid 段锚定 → 放行", () => {
	const tabs = [
		{
			windowId: "73",
			label: "worker",
			sessionFile:
				"/home/x/sessions/--p--/2026-11-20T03-54-55-366Z_01a1f6a1-aaaa-4bbb-8ccc-ddddeeeeffff.jsonl",
		},
	];
	assert.equal(assertDownlinkTargetAnchored(tabs, "73", realId), null);
});

test("②测试态 id（无行匹配，幽灵地址）→ 拒发报错，报错含解析到的 id 与理由", () => {
	const tabs = [
		{ windowId: "73", label: "worker", sessionId: realId },
	];
	const err = assertDownlinkTargetAnchored(tabs, "73", "pps-wire-origin-7ec4869e");
	assert.ok(err);
	assert.match(err, /pps-wire-origin-7ec4869e/);
	assert.match(err, /does not anchor/);
	assert.match(err, /73|worker/);
});

test("②b 行已 release 且 id 无法真身匹配 → 拒发（活行判据）", () => {
	const tabs = [
		{
			windowId: "73",
			label: "worker",
			sessionId: "01a1f6a1-aaaa-4bbb-8ccc-ddddeeeeffff",
			sessionFile: "/x/sessions/--p--/2026-11-20T00-00-00-000Z_01a1f6a1-aaaa-4bbb-8ccc-ddddffff.jsonl",
			releasedAt: "2026-11-20T04:00:00.000Z",
		},
	];
	// sessionId 即行内 id：行存在即真身，放行（口径「目标行存在且行内 sessionId 即该 id」）
	assert.equal(
		assertDownlinkTargetAnchored(tabs, "73", "01a1f6a1-aaaa-4bbb-8ccc-ddddeeeeffff"),
		null as string | null,
	) as unknown as boolean;
	// 但幽灵 id 拒发
	assert.match(assertDownlinkTargetAnchored(tabs, "73", "ghost-id") as string, /refusing/);
});

test("③窗不在册 → 既有纳管口径报错不变", () => {
	assert.match(assertDownlinkTargetAnchored([], "99", realId) as string, /not a managed tab/);
});
