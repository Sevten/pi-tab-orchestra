import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	appendEvent, readEvents, foldEvents, putBlob, getBlob, resolveEventsRoot,
	truncateIncompleteTail, acquireLock, releaseLock,
} from "../board/events.ts";

function tmpRoot(): string {
	return mkdtempSync(join(tmpdir(), "pps-events-"));
}

describe("events 写侧 API", () => {
	const roots: string[] = [];
	const mk = () => {
		const r = tmpRoot();
		roots.push(r);
		return r;
	};
	after(() => {
		for (const r of roots) rmSync(r, { recursive: true, force: true });
	});

	it("append + read 往返：一行一 JSON，顺序可回放", () => {
		const root = mk();
		for (let i = 0; i < 10; i++) appendEvent(root, { type: "note", tab: "t", text: `n${i}` });
		const evs = readEvents(root);
		assert.equal(evs.length, 10);
		assert.equal(evs[3].type, "note");
		assert.ok(evs.every((e) => e.v === 1 && e.id && e.at));
	});

	it("正文外置：blob sha256 去重，事件只带 bodyRef/len", () => {
		const root = mk();
		const text = "很长的正文".repeat(100);
		const a = appendEvent(root, { type: "deliver", tab: "t" }, { text });
		const b = appendEvent(root, { type: "deliver", tab: "t" }, { text });
		assert.equal(a.bodyRef, b.bodyRef);
		assert.equal(a.len, Buffer.byteLength(text));
		assert.equal(getBlob(root, a.bodyRef!), text);
		// blob 唯一文件
		const blobs = readdirSync(join(root, "blobs"));
		assert.equal(blobs.length, 1);
	});

	it("崩溃恢复：半尾行被丢弃，后续追加可解析", () => {
		const root = mk();
		appendEvent(root, { type: "spawn", tab: "t" });
		appendEvent(root, { type: "note", tab: "t", text: "完整" });
		// 模拟 kill -9 半行：手工追加不完整 JSON（无换行）
		const file = join(root, "events.jsonl");
		const raw = readFileSync(file, "utf8");
		writeFileSync(file, raw + '{"v":1,"id":"half","type":"no');
		assert.equal(readEvents(root).length, 2); // 读侧丢弃残行
		appendEvent(root, { type: "ack", tab: "t", disposition: "已交付" }); // 写侧先截断
		const evs = readEvents(root);
		assert.equal(evs.length, 3);
		assert.equal(evs[2].type, "ack");
		assert.equal(readEvents(root).length, 3); // 幂等：无残行再截断无损
	});

	it("truncateIncompleteTail：无换行整文件丢弃；完整文件不动", () => {
		const root = mk();
		const file = join(root, "events.jsonl");
		writeFileSync(file, '{"partial":no');
		truncateIncompleteTail(file);
		assert.equal(readFileSync(file, "utf8"), "");
		writeFileSync(file, '{"a":1}\n{"b":2}\n');
		truncateIncompleteTail(file);
		assert.equal(readFileSync(file, "utf8"), '{"a":1}\n{"b":2}\n');
	});

	it("重放 fold 与写时状态一致", () => {
		const root = mk();
		appendEvent(root, { type: "spawn", tab: "a", sessionId: "s1" });
		appendEvent(root, { type: "deliver", tab: "a", sessionId: "s1", kind: "提问", deliveryId: "d1" });
		appendEvent(root, { type: "note", tab: "a", sessionId: "s1", text: "备注X" });
		appendEvent(root, { type: "downlink", tab: "a", sessionId: "s1", downlinkId: "dl1" });
		appendEvent(root, { type: "consume", tab: "a", sessionId: "s1", messageId: "dl1" });
		appendEvent(root, { type: "ack", tab: "a", sessionId: "s1", deliveryId: "d1", disposition: "已交付" });
		appendEvent(root, { type: "close", tab: "a", sessionId: "s1", reason: "done" });
		const f = foldEvents(readEvents(root)).get("s1")!;
		assert.deepEqual(
			{ ...f },
			{
				tab: "a", sessionId: "s1", phase: "closed",
				lastDeliverId: "d1", lastDeliverKind: "提问",
				lastAckDisposition: "已交付", note: "备注X",
				deliverCount: 1, ackCount: 1, downlinkCount: 1, consumeCount: 1,
			},
		);
	});

	it("跨进程并发：20 写者各 100 条，无丢行坏行、顺序可回放", { timeout: 120_000 }, async () => {
		const root = mk();
		const child = join(import.meta.dirname, "../scripts/events-writer-child.ts");
		const kids = [];
		for (let w = 0; w < 20; w++) {
			kids.push(new Promise<number>((resolve) => {
				const p = spawn(process.execPath, [child, root, "100", String(w)], { stdio: ["ignore", "pipe", "pipe"] });
				let err = "";
				p.stderr.on("data", (d) => (err += d));
				p.on("close", (code) => {
					if (code !== 0) console.error(`writer ${w} failed: ${err}`);
					resolve(code ?? 1);
				});
			}));
		}
		const codes = await Promise.all(kids);
		assert.deepEqual(codes, Array(20).fill(0));
		const evs = readEvents(root);
		assert.equal(evs.length, 2000, "无丢行");
		// 无坏行由 readEvents 解析保证（坏行被跳过则计数不足）
		assert.ok(evs.every((e) => e.type === "deliver"));
		// 每写者内序号严格递增（顺序可回放）
		const perWriter = new Map<number, number[]>();
		for (const e of evs) {
			const w = e["writer"] as number;
			const seq = e["seq"] as number;
			(perWriter.get(w) ?? perWriter.set(w, []).get(w)!).push(seq);
		}
		assert.equal(perWriter.size, 20);
		for (const [, seqs] of perWriter) {
			assert.equal(seqs.length, 100);
			assert.deepEqual(seqs, seqs.slice().sort((a, b) => a - b));
		}
	});

	it("并发 20 写者进程内并行（同一事件循环）也零丢失", async () => {
		const root = mk();
		await Promise.all(
			Array.from({ length: 20 }, (_, w) =>
				new Promise<void>((resolve) => {
					setTimeout(() => {
						for (let i = 0; i < 100; i++) appendEvent(root, { type: "deliver", tab: `t${w}`, writer: w, seq: i });
						resolve();
					}, 0);
				}),
			),
		);
		// 同步写实际串行：100 行即无坏行
		assert.equal(readEvents(root).length, 2000);
	});

	it("死进程持有锁可接管；releaseLock 幂等", () => {
		const root = mk();
		acquireLock(root);
		assert.ok(existsSync(join(root, "write.lock")));
		// 锁文件内容写死一个不存在的 pid → 陈旧接管路径
		writeFileSync(join(root, "write.lock"), "999999999 0\n");
		appendEvent(root, { type: "note", tab: "t", text: "接管成功" });
		assert.equal(readEvents(root).length, 1);
		releaseLock(root);
		releaseLock(root); // 幂等
		assert.ok(!existsSync(join(root, "write.lock")));
	});

	it("resolveEventsRoot：分项目 slug 隔离 + env 隔离", () => {
		const base = mk();
		const a = resolveEventsRoot("我的 项目", base);
		const b = resolveEventsRoot("other", base);
		assert.notEqual(a, b);
		assert.ok(a.includes("events"));
		assert.ok(!a.includes(" "));
	});
});
