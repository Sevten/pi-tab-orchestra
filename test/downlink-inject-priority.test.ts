/**
 * 补录四十五：下行注入优先于版本检测（回归锁）。
 *
 * 事故形态：onDownlink 里先做版本检测（同步 fork git），git 变慢/抛错时注入被拖住或跳过，
 * 而下行队列消费即删 → 消息永久丢失，症状与「kickoff 没自领 / tab 无活动」无法区分。
 *
 * 本测试锁两件事：
 *  ① 源码层：`piSend(...)` 出现在 `reportDownlinkVersionDrift(...)` 之前；
 *  ② 行为层：版本检测抛错/阻塞时，注入照常发生。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("源码层：handlers 的 onDownlink 先注入再检测（顺序锁）", () => {
	const src = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	const onDownlinkAt = src.indexOf("onDownlink(dl)");
	assert.ok(onDownlinkAt > 0, "应能找到 onDownlink 回调");
	const body = src.slice(onDownlinkAt, onDownlinkAt + 4500); // +DSM CLAIMED block (post-injection)
	// 注入事务化后注入经 processDownlinkTx 调度；事务层内部仍是「先 pending
	// 标记 + inject，后（poll 层确认才 discard）」——顺序锁改锁事务调用在
	// 版本检测之前（注入路径不再有裸 pi.sendUserMessage(formatDownlinkMessage(dl)）。
	// A-fix (U2 follow-up): the poll claim delegates to the shared tx face
	// (claimDownlinkTx), which calls processDownlinkTx internally. The order
	// lock now requires the tx FACE before the version-drift check.
	const txAt = body.indexOf("claimDownlinkTx(dl");
	const checkAt = body.indexOf("reportDownlinkVersionDrift(dl");
	assert.ok(txAt > 0, "注入事务面（claimDownlinkTx）应在回调内");
	assert.ok(checkAt > 0, "版本检测调用应在回调内");
	assert.ok(
		txAt < checkAt,
		"注入必须先于版本检测：任何前置工作失败都会拖住注入",
	);
	// And the shared face itself still calls the tx primitive.
	const handlers = readFileSync(join(import.meta.dirname, "..", "handlers.ts"), "utf8");
	const faceAt = handlers.indexOf("const claimDownlinkTx");
	assert.ok(faceAt > 0, "共享认领面存在");
	const faceBody = handlers.slice(faceAt, faceAt + 4000);
	assert.ok(faceBody.indexOf("processDownlinkTx(") > 0, "共享面内部走事务原语");
	assert.ok(faceBody.indexOf("processDownlinkTx(") < faceBody.indexOf("recordDeliveryTransition("), "事务先于台账（注入先于记账）");
});

test("行为层：注入不依赖版本检测结果（检测抛错也照常注入）", async () => {
	// 用最小替身复刻 onDownlink 结构：先注入，再调检测（检测内部吞掉一切异常）
	const order: string[] = [];
	const { reportDownlinkVersionDrift, resetVersionAlertOnce } = await import("../core/version-alert.ts");
	resetVersionAlertOnce();

	const onDownlink = (dl: { sender: { label: string; project: string; version?: string } }) => {
		order.push("inject");
		reportDownlinkVersionDrift(dl, {
			loaded: "aaa1111",
			onDisk: () => {
				throw new Error("git hung 3s");
			},
			notify: () => {
				throw new Error("notify boom");
			},
		});
	};
	onDownlink({ sender: { label: "pm", project: "/p", version: "bbb2222" } });
	assert.deepEqual(order, ["inject"], "注入发生在检测之前，且检测未抛断流程");
	// 让 setImmediate 跑完，确认异步段也没把异常冒出来
	await new Promise<void>((r) => setImmediate(() => setImmediate(r)));
	assert.deepEqual(order, ["inject"], "异步检测不改变已完成的注入");
});
