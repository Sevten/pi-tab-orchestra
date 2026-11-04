import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleCtlRequest, CtlServer, callCtl } from "../ctl-socket.ts";

function fakeDeps() {
	const calls: string[] = [];
	return {
		calls,
		deps: {
			getState: () => ({ v: 1, sessionId: "s1", phase: "idle" }),
			steer: (m: string) => void calls.push(`steer:${m}`),
			abort: () => void calls.push("abort"),
		},
	};
}

test("getState：白名单内，响应带 data 与 id 回显", () => {
	const d = fakeDeps();
	const resp = JSON.parse(handleCtlRequest(JSON.stringify({ id: "r1", type: "getState" }), d.deps));
	assert.equal(resp.success, true);
	assert.equal(resp.command, "getState");
	assert.equal(resp.id, "r1");
	assert.equal(resp.data.v, 1);
	assert.deepEqual(d.calls, []);
});

test("steer：空消息 E_BAD_REQUEST，有消息则投递并 accepted", () => {
	const d = fakeDeps();
	const bad = JSON.parse(handleCtlRequest(JSON.stringify({ type: "steer", message: "  " }), d.deps));
	assert.equal(bad.success, false);
	assert.equal(bad.error.code, "E_BAD_REQUEST");
	const ok = JSON.parse(handleCtlRequest(JSON.stringify({ type: "steer", message: "换方向" }), d.deps));
	assert.equal(ok.success, true);
	assert.deepEqual(d.calls, ["steer:换方向"]);
});

test("abort：中止且不销毁（响应只有 accepted）", () => {
	const d = fakeDeps();
	const resp = JSON.parse(handleCtlRequest(JSON.stringify({ type: "abort" }), d.deps));
	assert.equal(resp.success, true);
	assert.deepEqual(d.calls, ["abort"]);
});

test("白名单外命令与坏 JSON：E_UNKNOWN_COMMAND / E_BAD_REQUEST，不执行任何动作", () => {
	const d = fakeDeps();
	const unknown = JSON.parse(handleCtlRequest(JSON.stringify({ type: "prompt", message: "x" }), d.deps));
	assert.equal(unknown.success, false);
	assert.equal(unknown.error.code, "E_UNKNOWN_COMMAND");
	assert.match(unknown.error.message, /getState\/steer\/abort/);
	const garbage = JSON.parse(handleCtlRequest("not json", d.deps));
	assert.equal(garbage.success, false);
	assert.equal(garbage.error.code, "E_BAD_REQUEST");
	assert.deepEqual(d.calls, []);
});

test("真 socket 回路：server 起停 + 客户端一问一答", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ctl-"));
	const path = join(dir, "test.sock");
	const d = fakeDeps();
	const server = new CtlServer(path, d.deps);
	server.start();
	try {
		const state = await callCtl(path, { type: "getState" });
		assert.equal(state.success, true);
		assert.equal(state.data?.phase, "idle");

		const steer = await callCtl(path, { id: "x9", type: "steer", message: "停下改方向" });
		assert.equal(steer.success, true);
		assert.equal(steer.id, "x9");
		assert.deepEqual(d.calls, ["steer:停下改方向"]);

		const aborted = await callCtl(path, { type: "abort" });
		assert.equal(aborted.success, true);
		assert.deepEqual(d.calls, ["steer:停下改方向", "abort"]);
	} finally {
		server.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("client：打不通（无 socket 文件）如实 reject", async () => {
	await assert.rejects(
		callCtl("/nonexistent/ctl/nope.sock", { type: "getState" }, 500),
		/Error|ENOENT|timeout/i,
	);
});
