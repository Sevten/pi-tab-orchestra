import assert from "node:assert/strict";
import { test } from "node:test";
import { isPrunableRelay, resolveChain, type EntryLike } from "../breadcrumbs.ts";

const ENTER = "project-switch-enter";

function msg(role: string, content: unknown): EntryLike {
	return { type: "message", message: { role, content } } as never;
}

function relayEntries(): EntryLike[] {
	return [
		{ type: "session" },
		{
			type: "custom",
			customType: ENTER,
			data: { from: { cwd: "/a", file: "/a.jsonl" }, at: "t" },
		},
		msg("user", [{ type: "text", text: "kickoff + contract" }]),
		msg("assistant", [
			{ type: "toolCall", id: "1", name: "switch_project", arguments: {} },
		]),
		{ type: "message", message: { role: "toolResult", content: [] } },
		msg("assistant", [{ type: "text", text: "Switch queued." }]),
		{ type: "custom", customType: "project-switch-leave", data: {} },
	];
}

test("isPrunableRelay: pure relay session is prunable", () => {
	assert.equal(isPrunableRelay(relayEntries()), true);
});

test("isPrunableRelay: no enter marker is never prunable", () => {
	assert.equal(isPrunableRelay([{ type: "session" }]), false);
});

test("isPrunableRelay: work tool call blocks pruning", () => {
	const e = relayEntries();
	(e[3].message as { content: unknown[] }).content = [
		{ type: "toolCall", id: "1", name: "bash", arguments: {} },
	];
	assert.equal(isPrunableRelay(e), false);
});

test("isPrunableRelay: extra user message blocks pruning", () => {
	const e = relayEntries();
	e.splice(2, 0, msg("user", [{ type: "text", text: "actually also do X" }]));
	assert.equal(isPrunableRelay(e), false);
});

test("isPrunableRelay: empty session with only enter marker is prunable", () => {
	assert.equal(
		isPrunableRelay([
			{ type: "session" },
			{ type: "custom", customType: ENTER, data: { from: {} } },
		]),
		true,
	);
});

test("resolveChain: walks origins oldest-first with cycle guard", async () => {
	const files: Record<string, EntryLike[]> = {
		"/c.jsonl": [
			{
				type: "custom",
				customType: ENTER,
				data: { from: { cwd: "/b", file: "/b.jsonl" } },
			},
		],
		"/b.jsonl": [
			{
				type: "custom",
				customType: ENTER,
				data: { from: { cwd: "/a", file: "/a.jsonl" } },
			},
		],
		"/a.jsonl": [
			// cycle: points back into the chain
			{
				type: "custom",
				customType: ENTER,
				data: { from: { cwd: "/c", file: "/c.jsonl" } },
			},
		],
	};
	const chain = await resolveChain(
		[
			{
				type: "custom",
				customType: ENTER,
				data: { from: { cwd: "/c", file: "/c.jsonl" } },
			},
		],
		async (f) => files[f] ?? [],
	);
	assert.deepEqual(chain.map((l) => l.file), ["/c.jsonl", "/b.jsonl", "/a.jsonl"]);
});
