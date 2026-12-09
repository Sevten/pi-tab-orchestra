/**
 * 补录五十五B：ctl server 对端存活防御（route-adopt 消亡根因回归）。
 *
 * 根因：探针方（auto-adopt/session-hint 认窗探测、callCtl 短超时）会在应答
 * 到达前 destroy 连接；被探 tab 事件循环忙（启动期）时迟到的 socket.write
 * 撞 EPIPE，连接 socket 未接 error 监听 → uncaughtException → 宿主 pi
 * 整进程退出（tab 拉起 ~3s 静默消亡，实证 scripts/driver-repro55.ts 复现）。
 *
 * 修复语义：对端消失 = 控制面尽力而为，静默清场；server 存活、后续连接照常应答。
 */
import "./setup-guard.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const DIR = mkdtempSync(join(tmpdir(), "pps-ctl-epipe-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

import { CtlServer, callCtl } from "../infra/ctl-socket.ts";
import { ctlSocketPath } from "../domain/snapshot.ts";

function slowDeps(release: () => void) {
	let resolveSlow: (() => void) | undefined;
	const p = new Promise<void>((r) => (resolveSlow = r));
	return {
		deps: {
			getState: () => ({ v: 1, sessionId: "s1", phase: "idle" }),
			steer: (_m: string) => {},
			abort: () => {},
			// 慢异步动作：模拟宿主事件循环忙时 remodel 出答被探针超时 destroy 撞上
			remodel: async (m: string) => {
				await p;
				return { model: `zai/${m}` };
			},
			declareSilence: (_m: number) => {},
		revokePending: (_id: string) => {},
			compact: async () => ({ tokensBefore: null, estimatedTokensAfter: null, summaryLen: null, unified: false }),
		},
		release: () => {
			release();
			resolveSlow?.();
		},
	};
}

test("对端在慢应答前 destroy → 不崩、不写、后续连接照常应答", async () => {
	const path = ctlSocketPath("epipe-victim", DIR);
	let released = false;
	const d = slowDeps(() => {
		released = true;
	});
	const server = new CtlServer(path, d.deps);
	after(() => server.stop());
	server.start();
	await delay(50);

	// 探针 1：发慢请求后立刻 destroy（callCtl 超时 destroy 同形）
	await new Promise<void>((resolve) => {
		const sock = connect(path);
		sock.on("connect", () => {
			sock.write(`${JSON.stringify({ id: "slow", type: "remodel", model: "glm" })}\n`);
			sock.destroy(); // 应答未到就走人
			resolve();
		});
		sock.on("error", () => resolve());
	});
	await delay(30);
	d.release(); // 服务器此刻才出答 → 旧代码在此 EPIPE uncaught 崩宿主
	await delay(50);
	assert.ok(released);

	// 探针 2：同 server 后续连接必须照常一问一答（修复后 server 存活）
	const resp = await callCtl(path, { id: "after", type: "getState" });
	assert.equal(resp.success, true);
	assert.equal(resp.data!.phase, "idle");
});
