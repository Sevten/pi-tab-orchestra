/**
 * pi-tab-orchestra — manage multiple pi processes (tabs) in one tmux
 * window set: manual create/switch/close, agent dispatch with contracts,
 * and mailbox-based report returns. See DESIGN-v2.md.
 *
 * 纯入口（2026-11-14 index 巨石拆分单）：构造共享态（context.ts）→ 依次
 * 接线各模块——卡片渲染器（renderers.ts）、事件处理器与邮箱管道
 * （handlers.ts）、工具群（tools/*）、用户命令（commands.ts +
 * commands-project.ts）。全部行为逻辑在各模块内，本文件不含业务代码。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createState } from "./context.ts";
import { registerRenderers } from "./renderers.ts";
import { registerHandlers } from "./handlers.ts";
import { registerSpawnTools } from "./tools/spawn.ts";
import { registerRouteTools } from "./tools/route.ts";
import { registerCommunicationTools } from "./tools/communication.ts";
import { registerBoardTools } from "./tools/board.ts";
import { registerStewardCard } from "./board/steward-card.ts";
import { registerPmCharter } from "./board/pm-charter.ts";
import { registerLifecycleTools } from "./tools/lifecycle.ts";
import { registerSupervisionTools } from "./tools/supervision.ts";
import { registerProjectTools } from "./tools/project.ts";
import { registerCommands } from "./commands.ts";
import { registerConvocationCommands } from "./commands-convocation.ts";
import { runDispatch } from "./tools/spawn.ts";
import { setDeliveryDrainDeps, setDeliveryRowSource } from "./board/board.ts";
import type { DrainDeps as DrainDepsType } from "./domain/delivery/delivery-pipeline.ts";
import { openRegistry } from "./domain/registry.ts";
import { writeDownlink } from "./delivery/downlink.ts";
import { recordDeliveryTransition } from "./domain/delivery/ledger.ts";
import { resolveStateRoot } from "./domain/dispositions.ts";
import { callCtl } from "./infra/ctl-socket.ts";
import { ctlSocketPath } from "./domain/snapshot.ts";
import { basename } from "node:path";
import { setRegistryRepairSink } from "./domain/registry.ts";
import { emitEvent } from "./core/events.ts";
import { physicalKeyOf } from "./domain/registry.ts";

export default function (pi: ExtensionAPI) {
	const s = createState(pi);

	// registry-project-truth single (2026-12-08): relative-literal project row
	// repairs (one-time mechanical backfill on registry load) leave one
	// system(repair) event per repaired row - never silently rewritten.
	setRegistryRepairSink((repaired) => {
		for (const row of repaired) {
			emitEvent({
				type: "system",
				subtype: "registry-project-repair",
				tab: row.label,
				project: row.project,
				...(row.sessionId ? { sessionId: row.sessionId } : {}),
				windowId: physicalKeyOf(row),
				by: "registry-load",
			});
		}
	});

	// DSM: delivery drain production adapters (board tick runs drainDeliveries).
	setDeliveryDrainDeps({
		dispatch: (payload) => {
			const plan = payload.plan!;
			const origin = payload.origin!;
			return runDispatch(s, plan, { cwd: origin.cwd, sessionId: origin.sessionId, ...(origin.file ? { file: origin.file } : {}) });
		},
		sendMessage: async (payload, id) => {
			try {
				const row = openRegistry().load().find((r) => r.label === payload.targetRef || r.tabId === payload.targetRef || r.sessionId === payload.targetSessionId);
				if (!row?.sessionId) return { ok: false, message: `queued message target ${payload.targetRef} no longer resolvable` };
				const dl = writeDownlink(
					s.mailboxDir,
					{
						targetSessionId: row.sessionId,
						sender: { label: basename(process.cwd()), project: process.cwd() },
						text: payload.text ?? "",
						...(payload.task ? { task: true } : {}),
						at: new Date().toISOString(),
					},
				);
				// Link the delivery id (P-number) to the downlink envelope id (bus id):
				// the worker-side CLAIMED/ACCEPTED/LANDED faces run on the bus id, and
				// this alias event makes the two id spaces one chain on the ledger.
				recordDeliveryTransition(
					{ deliveryId: dl.id, from: "QUEUED", to: "QUEUED", by: "agent:dispatch", direction: "down", kind: "downlink", aliasOf: id },
					{ stateRoot: resolveStateRoot() },
				);
				return { ok: true, message: `delivered queued ${id}` };
			} catch (err) {
				return { ok: false, message: err instanceof Error ? err.message : String(err) };
			}
		},
		steer: async (payload, id) => {
			try {
				const row = openRegistry().load().find((r) => r.label === payload.targetRef || r.tabId === payload.targetRef || r.sessionId === payload.targetSessionId);
				if (!row?.sessionId) return { ok: false, message: `queued steer target ${payload.targetRef} no longer resolvable` };
				const resp = await callCtl(ctlSocketPath(row.sessionId), { type: "steer", message: payload.text ?? "" });
				return resp.success ? { ok: true, message: `steered ${row.label ?? payload.targetRef}` } : { ok: false, message: resp.error?.message ?? "steer rejected" };
			} catch (err) {
				return { ok: false, message: err instanceof Error ? err.message : String(err) };
			}
		},
		rows: [],
	});
	// G1's live-row face: read fresh from the registry at each drain tick.
	setDeliveryRowSource(() => openRegistry().load() as unknown as DrainDepsType["rows"]);

	// 自定义消息卡片（提问/投递/下行/回执/墓碑）——呈现层，零机械效果。
	registerRenderers(pi, s);
	// P1 1.5 大管家镜头卡 + 台账块（origin 角色搭便车注入；PM 镜头=看板自动过滤）。
	// 注册序最先：input 事件多 handler 时后注册者的返回值覆盖前者，本卡恒返回
	// undefined，必须排在 board 的 input 处理器之前以免吞掉其 handled 结果。
	registerStewardCard(pi, s);
	// P2 第二单：项目管家章程常驻块（PM session_start 注入+压缩重注；不注册 input，不碰 1.5 注册序契约）
	registerPmCharter(pi, s);

	// 事件处理器 + 运行时管道：快照自报、policy/预算装配、ctl 控制面、
	// 空闲自退、settle 自动投递、邮箱轮询（唯一通信总线的 origin 侧收信）。
	registerHandlers(pi, s);

	// 工具群：派遣 / 通信 / 看板与历史 / 生命周期 / 监督 / 项目迁移。
	registerSpawnTools(pi, s);
	// M4：/route 用户命令需 route 工具侧的共用 deps 管线（registerRouteTools 返回）。
	const { depsFor } = registerRouteTools(pi, s);
	registerConvocationCommands(pi, s, { depsFor });
	registerCommunicationTools(pi, s);
	registerBoardTools(pi, s);
	registerLifecycleTools(pi, s);
	registerSupervisionTools(pi, s);
	registerProjectTools(pi, s);

	// 用户命令：/tabs /attach /handoff /return-project + 项目级命令群。
	registerCommands(pi, s);
}
