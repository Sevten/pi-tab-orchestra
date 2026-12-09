import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleCtlRequest, CtlServer, callCtl } from "../infra/ctl-socket.ts";

function fakeDeps() {
	const calls: string[] = [];
	return {
		calls,
		deps: {
			getState: () => ({ v: 1, sessionId: "s1", phase: "idle" }),
			steer: (m: string) => void calls.push(`steer:${m}`),
			abort: () => void calls.push("abort"),
			// 补录五：remodel 异步；测试替身按名字成败两路走
			remodel: async (m: string) => {
				calls.push(`remodel:${m}`);
				if (m === "bad") throw new Error('model "bad" not found in this session\'s model catalog');
				return { model: `zai/${m}` };
			},
			declareSilence: (m: number) => void calls.push(`silence:${m}`),
			// revoke 第四态修复单：同步替身，记下调用供断言
			revokePending: (id: string) => void calls.push(`revoke-pending:${id}`),
			// 遥控压缩（2026-11-22 拍板单）：异步替身，按名字成功/E_BUSY/E_COMPACTING 分路
			compact: async () => {
				calls.push("compact");
				return { tokensBefore: 100000, estimatedTokensAfter: 20000, summaryLen: 3500, unified: true };
			},
		},
	};
}

test("getState：白名单内，响应带 data 与 id 回显", async () => {
	const d = fakeDeps();
	const resp = JSON.parse(await handleCtlRequest(JSON.stringify({ id: "r1", type: "getState" }), d.deps));
	assert.equal(resp.success, true);
	assert.equal(resp.command, "getState");
	assert.equal(resp.id, "r1");
	assert.equal(resp.data.v, 1);
	assert.deepEqual(d.calls, []);
});

test("steer：空消息 E_BAD_REQUEST，有消息则投递并 accepted", async () => {
	const d = fakeDeps();
	const bad = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "steer", message: "  " }), d.deps));
	assert.equal(bad.success, false);
	assert.equal(bad.error.code, "E_BAD_REQUEST");
	const ok = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "steer", message: "换方向" }), d.deps));
	assert.equal(ok.success, true);
	assert.deepEqual(d.calls, ["steer:换方向"]);
});

test("abort：中止且不销毁（响应只有 accepted）", async () => {
	const d = fakeDeps();
	const resp = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "abort" }), d.deps));
	assert.equal(resp.success, true);
	assert.deepEqual(d.calls, ["abort"]);
});

test("remodel：异步直通成功回执新模型；查无/空名如实报错且不吞动作", async () => {
	const d = fakeDeps();
	const ok = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "remodel", model: "glm" }), d.deps));
	assert.equal(ok.success, true);
	assert.equal(ok.data?.model, "zai/glm");
	assert.deepEqual(d.calls, ["remodel:glm"]);
	const miss = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "remodel", model: "bad" }), d.deps));
	assert.equal(miss.success, false);
	assert.match(miss.error.message, /not found/);
	const empty = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "remodel", model: " " }), d.deps));
	assert.equal(empty.error.code, "E_BAD_REQUEST");
});

test("白名单外命令与坏 JSON：E_UNKNOWN_COMMAND / E_BAD_REQUEST，不执行任何动作", async () => {
	const d = fakeDeps();
	const unknown = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "prompt", message: "x" }), d.deps));
	assert.equal(unknown.success, false);
	assert.equal(unknown.error.code, "E_UNKNOWN_COMMAND");
	assert.match(unknown.error.message, /getState\/steer\/abort\/remodel/);
	const garbage = JSON.parse(await handleCtlRequest("not json", d.deps));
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

		const remodeled = await callCtl(path, { type: "remodel", model: "glm" });
		assert.equal(remodeled.success, true);
		assert.equal(remodeled.data?.model, "zai/glm");
		assert.deepEqual(d.calls.at(-1), "remodel:glm");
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

test("expected-silence：白名单内，minutes 必须为正数；转发 deps.declareSilence", async () => {
	const d = fakeDeps();
	const ok = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "expected-silence", minutes: 40 }), d.deps));
	assert.equal(ok.success, true);
	assert.deepEqual(d.calls, ["silence:40"]);
	const bad = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "expected-silence", minutes: 0 }), d.deps));
	assert.equal(bad.success, false);
	assert.equal(bad.error?.code, "E_BAD_REQUEST");
	const bad2 = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "expected-silence" }), d.deps));
	assert.equal(bad2.success, false);
});

test("revoke-pending：合法 downlinkId 落 dep；空/缺参 E_BAD_REQUEST", async () => {
	const d = fakeDeps();
	const ok = JSON.parse(await handleCtlRequest(JSON.stringify({ id: "r4", type: "revoke-pending", downlinkId: "dl-abc" }), d.deps));
	assert.equal(ok.success, true);
	assert.deepEqual(ok.data, { downlinkId: "dl-abc" });
	assert.ok(d.calls.includes("revoke-pending:dl-abc"));
	const empty = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "revoke-pending", downlinkId: "  " }), d.deps));
	assert.equal(empty.success, false);
	assert.equal(empty.error?.code, "E_BAD_REQUEST");
	const missing = JSON.parse(await handleCtlRequest(JSON.stringify({ type: "revoke-pending" }), d.deps));
	assert.equal(missing.success, false);
});
