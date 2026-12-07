/**
 * ctl-socket — P4 控制面：tab 侧 unix domain socket server + origin 侧轻客户端。
 *
 * 设计（DESIGN-final §3.3.4，▲已决 2026-11-04）：
 * - 协议对齐 pi RPC（rpc-types）：请求 {id?, type: 命令, ...参数}，
 *   响应 {type:"response", command, success, data?|error}；白名单 getState/steer/abort/remodel/expected-silence/compact。
 * - 无 hello（版本并入 getState 响应——`version` 字段 = 本进程加载的代码版本，补录五十）；
 *   无 send（注入走 B1 邮件，socket 只管干预）；
 * - 管理闸门在 origin 工具层（registry 有账的受管 tab），传输层只靠 ctl/ 目录 0700；
 * - 无降级矩阵：打不通 = tab 不在控制面，如实报错（无旧版扩展需要兼容）；
 * - 原则 15：一问一答毫秒级，客户端 2s 超时。
 */

import { connect, createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { LOADED_CODE_VERSION } from "../core/version.ts";

export const CTL_PROTOCOL_VERSION = 1;

/** 白名单命令（协议对齐 pi rpc-types 的形状；子集见上） */
export type CtlRequest =
	| { id?: string; type: "getState" }
	| { id?: string; type: "steer"; message: string }
	| { id?: string; type: "abort" }
	/** 补录五：运行时换当前会话模型（tab 扩展侧 registry 解析 + pi.setModel） */
	| { id?: string; type: "remodel"; model: string }
	/** 第 3 单：预期沉默期自报/续报（分钟）；快照自报，watchdog turn-hung 据此抬阈 */
	| { id?: string; type: "expected-silence"; minutes: number }
	/** 遥控压缩（2026-11-22 拍板单）：遥控目标会话执行 /unified（置 unified 拦截标志 +
	 *  ctx.compact，走 unified 骨架卡管线）。isIdle 门禁：忙碌回 E_BUSY 不排队——
	 *  铁律：手动压缩会 abort 在跑回合且不续跑，绝不腰斉工人。isCompacting 判重入。 */
	| { id?: string; type: "compact" }
	/** Revoke fourth-state fix (2026-12-07): when the origin revokes an
	 *  unconsumed downlink it tells the tab to append the dl-revoke session
	 *  marker (append-only), closing the injected-but-not-landed pending trace
	 *  and blocking reinjection/redelivery. Zero LLM, zero in-process state:
	 *  the entry persists in the session jsonl. */
	| { id?: string; type: "revoke-pending"; downlinkId: string };

/** remodel 成功回执：实际生效的 provider/id（+ 可选 thinking 档位） */
export interface RemodelResult {
	model: string;
	thinkingLevel?: string;
}

/** compact 成功回执：只报四个字段（拍板口径，第一版不暴露 customInstructions）。 */
export interface CompactResult {
	tokensBefore: number | null;
	estimatedTokensAfter?: number | null;
	summaryLen: number | null;
	/** true = 走了 unified 骨架卡管线（拦截命中）；false = 落回原生摘要。 */
	unified: boolean;
}

export interface CtlError {
	code:
		| "E_UNKNOWN_COMMAND"
		| "E_BAD_REQUEST"
		| "E_INTERNAL"
		| "E_TIMEOUT"
		| "E_CONNECT"
		/** compact 专属（2026-11-22 拍板单）：目标在跑回合——不排队，绝不腰斉工人 */
		| "E_BUSY"
		/** compact 专属：压缩已在进行中（重入拒绝）或上一笔未收尾 */
		| "E_COMPACTING";
	message: string;
}

export interface CtlResponse {
	id?: string;
	type: "response";
	command: string;
	success: boolean;
	data?: Record<string, unknown>;
	error?: CtlError;
}

/** tab 侧能力注入：index.ts 把 pi 扩展 API 翻译成这三个函数 */
export interface CtlDeps {
	/** 实时状态（含协议版本 v） */
	getState(): Record<string, unknown>;
	/** 打断纠偏：消息已由调用方（origin 工具）加来源前缀 */
	steer(message: string): void;
	/** 中止当前回合：进程与窗口不动 */
	abort(): void;
	/** 补录五：换当前会话模型；解析失败/provider 未配认证时 reject（消息如实上报） */
	remodel(model: string): Promise<RemodelResult>;
	/** 第 3 单：预期沉默期自报（分钟）；写快照 expectedSilence（重复调用即续报） */
	declareSilence(minutes: number): void;
	/** 遥控压缩（2026-11-22 拍板单）：置 unified 标志 + ctx.compact；忙碌/重入 reject，
	 *  压缩完成（或失败）才 resolve/reject——消息如实上报 origin。 */
	compact(): Promise<CompactResult>;
	/** Revoke fourth-state fix (2026-12-07): write the dl-revoke session marker
	 *  (writeRevokeMarker), closing the injected-but-not-landed pending trace and
	 *  blocking reinjection/redelivery. Zero LLM, zero in-process state. */
	revokePending(downlinkId: string): void;
}

/**
 * getState 响应的版本指纹（补录五十，2026-11-18）：始终注入目标进程**实际加载**的代码版本
 * （`core/version.ts` 的 `LOADED_CODE_VERSION`，模块首载冻结）。spawn 侧据此判断目标窗进程
 * 是不是在跑旧代码（ESM 缓存不随仓库更新失效）。在此处兜底注入而非依赖 `deps.getState`
 * 的组装处：任何调用方（含测试站替）都天然带版本，不会漏接。
 */
function withCodeVersion(data: Record<string, unknown>): Record<string, unknown> {
	if (typeof data.version === "string" && data.version) return data; // 调用方显式给出则以其为准
	return { ...data, version: LOADED_CODE_VERSION };
}

/** 纯函数：处理一行请求 → 一行响应（单测直接打这里；remodel 依赖异步，允许返回 Promise） */
export function handleCtlRequest(line: string, deps: CtlDeps): string | Promise<string> {
	const respond = (r: CtlResponse): string => JSON.stringify(r);
	let req: CtlRequest;
	try {
		const parsed: unknown = JSON.parse(line);
		if (typeof parsed !== "object" || parsed === null || typeof (parsed as { type?: unknown }).type !== "string") {
			return respond({
				type: "response",
				command: "?",
				success: false,
				error: { code: "E_BAD_REQUEST", message: "request must be an object with a string `type`" },
			});
		}
		req = parsed as CtlRequest;
	} catch {
		return respond({
			type: "response",
			command: "?",
			success: false,
			error: { code: "E_BAD_REQUEST", message: `invalid JSON: ${line.slice(0, 120)}` },
		});
	}

	const echo = (r: Omit<CtlResponse, "id" | "type">): string =>
		respond({ type: "response", ...r, ...(req.id != null ? { id: req.id } : {}) });

	try {
		switch (req.type) {
			case "getState":
				return echo({ command: "getState", success: true, data: withCodeVersion(deps.getState()) });
			case "steer":
				if (typeof req.message !== "string" || !req.message.trim()) {
					return echo({
						command: "steer",
						success: false,
						error: { code: "E_BAD_REQUEST", message: "steer requires a non-empty `message`" },
					});
				}
				deps.steer(req.message);
				return echo({ command: "steer", success: true, data: { accepted: true } });
			case "abort":
				deps.abort();
				return echo({ command: "abort", success: true, data: { accepted: true } });
			case "remodel": {
				if (typeof req.model !== "string" || !req.model.trim()) {
					return echo({
						command: "remodel",
						success: false,
						error: { code: "E_BAD_REQUEST", message: "remodel requires a non-empty `model`" },
					});
				}
				// tab 侧异步解析 + setModel；失败（目录无此模型 / provider 未配认证）原样进 error.message
				return deps.remodel(req.model).then(
					(result) => echo({ command: "remodel", success: true, data: { ...result } }),
					(err: unknown) =>
						echo({
							command: "remodel",
							success: false,
							error: { code: "E_INTERNAL", message: err instanceof Error ? err.message : String(err) },
						}),
					);
				}
			case "expected-silence": {
				if (typeof req.minutes !== "number" || !(req.minutes > 0)) {
					return echo({
						command: "expected-silence",
						success: false,
						error: { code: "E_BAD_REQUEST", message: "expected-silence requires a positive `minutes`" },
					});
				}
				deps.declareSilence(req.minutes);
				return echo({ command: "expected-silence", success: true, data: { minutes: req.minutes } });
			}
			case "compact": {
				// 门禁在 deps（tab 侧 knows isIdle/compacting 真值）；此处只负责异步直通。
				return deps.compact().then(
					(result) => echo({ command: "compact", success: true, data: { ...result } }),
					(err: unknown) => {
						const msg = err instanceof Error ? err.message : String(err);
						const code = /E_BUSY|E_COMPACTING/.test(msg) ? (msg.includes("E_COMPACTING") ? "E_COMPACTING" : "E_BUSY") : "E_INTERNAL";
						return echo({ command: "compact", success: false, error: { code, message: msg } });
					},
				);
			}
			case "revoke-pending": {
				// Revoke fourth-state fix (2026-12-07): write the dl-revoke session marker.
				// Synchronous, zero LLM; downlinkId validation mirrors expected-silence
				// (non-empty string).
				if (typeof req.downlinkId !== "string" || !req.downlinkId.trim()) {
					return echo({
						command: "revoke-pending",
						success: false,
						error: { code: "E_BAD_REQUEST", message: "revoke-pending requires a non-empty `downlinkId`" },
					});
				}
				deps.revokePending(req.downlinkId);
				return echo({ command: "revoke-pending", success: true, data: { downlinkId: req.downlinkId } });
			}
			default:
				return echo({
					command: String((req as { type: unknown }).type),
					success: false,
					error: {
						code: "E_UNKNOWN_COMMAND",
						message: `command "${String((req as { type: unknown }).type)}" not in whitelist (getState/steer/abort/remodel/expected-silence/compact/revoke-pending)`,
					},
				});
		}
	} catch (err) {
		return echo({
			command: String(req.type),
			success: false,
			error: { code: "E_INTERNAL", message: err instanceof Error ? err.message : String(err) },
		});
	}
}

/** tab 侧 server：unix socket，newline-JSON 分帧，一问一答 */
export class CtlServer {
	private server: Server | null = null;
	private readonly socketPath: string;
	private readonly deps: CtlDeps;

	constructor(socketPath: string, deps: CtlDeps) {
		this.socketPath = socketPath;
		this.deps = deps;
	}

	start(): void {
		this.stop(); // 幂等：换会话重开时先关旧的
		// 目录先行（P8 e2e 实测踩坑 2026-11-08）：快照首写与 ctl 开听竞逐时，
		// ctl/ 可能尚不存在，listen 直接撞 EACCES/ENOENT——且未接 error 事件会
		// 以未处理异常拖垮宿主 pi（扩展失控面，绝不许可）。
		try {
			mkdirSync(dirname(this.socketPath), { recursive: true });
		} catch {
			/* 创建失败也继续：listen 侧统一降级 */
		}
		if (existsSync(this.socketPath)) rmSync(this.socketPath); // 陈旧 socket 文件
		this.server = createServer((socket: Socket) => {
			let buf = "";
			// remodel 可能异步出答：按到达顺序串行应答，保持一问一答的确定性
			let queue: Promise<void> = Promise.resolve();
			// 对端存活防御（补录五十五B，route-adopt 消亡根因修复）：探针方
			// （callCtl 150ms/750ms 超时、auto-adopt/session-hint 认窗探测）会在
			// 应答到达前 destroy 连接；本会话事件循环忙（启动期尤其如此）时迟到的
			// socket.write 撞 EPIPE——旧代码连接 socket 未接 error 监听 →
			// uncaughtException → 宿主 pi 整进程退出（tab 拉起 ~3s 静默消亡）。
			// 控制面是尽力而为面：对端消失即静默清场，绝不拖垮宿主。
			socket.on("error", () => {
				try {
					socket.destroy();
				} catch {
					/* already destroyed */
				}
			});
			socket.on("close", () => {
				buf = "";
			});
			socket.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				let nl: number;
				while ((nl = buf.indexOf("\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					queue = queue.then(() => {
						if (socket.destroyed) return; // 对端已走：不写，宁丢一答不丢一进程
						let out: string | Promise<string>;
						try {
							out = handleCtlRequest(line, this.deps);
						} catch (err) {
							out = JSON.stringify({
								command: line,
								success: false,
								error: { code: "E_INTERNAL", message: err instanceof Error ? err.message : String(err) },
							});
						}
						const write = (s: string) => {
							if (socket.destroyed) return;
							try {
								socket.write(`${s}\n`);
							} catch {
								/* 同步写失败（EPIPE 等）：对端已走，静默丢弃 */
							}
						};
						if (out instanceof Promise) void out.then(write, () => {/* 异步出答失败：静默 */});
						else write(out);
					});
				}
			});
		});
		// 控制面开听失败（目录不可建/权限/socket 上限等）只降级为“本会话无 ctl”，
		// 不 crash 宿主：callCtl 侧本就会如实报 unreachable。
		this.server.on("error", () => {
			this.server = null;
		});
		this.server.listen(this.socketPath, () => {
			// 传输层边界：本机同用户（ctl/ 目录 0700 之上的再加一道文件级收紧）
			try {
				chmodSync(this.socketPath, 0o600);
				chmodSync(dirname(this.socketPath), 0o700);
			} catch {
				/* 不因权限收紧失败而拒绝服务：目录边界已由创建时保证 */
			}
		});
	}

	stop(): void {
		if (this.server) {
			this.server.close();
			for (const s of this.server.listeners("connection") as never[]) {
				/* no-op：close() 即足够，遗留连接随进程退出 */
			}
			this.server = null;
		}
		if (existsSync(this.socketPath)) rmSync(this.socketPath, { force: true });
	}
}

/** origin 侧轻客户端：拨号 → 发一条 → 收一条 → 挂断；2s 超时 */
export function callCtl(
	socketPath: string,
	req: CtlRequest,
	timeoutMs = 2000,
): Promise<CtlResponse> {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		let buf = "";
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			fn();
		};
		const timer = setTimeout(
			() => finish(() => reject(new Error(`ctl timeout after ${timeoutMs}ms`))),
			timeoutMs,
		);
		socket.on("connect", () => {
			socket.write(`${JSON.stringify(req)}\n`);
		});
		socket.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				const line = buf.slice(0, nl).trim();
				if (line) {
					try {
						const resp = JSON.parse(line) as CtlResponse;
						finish(() => resolve(resp));
					} catch (err) {
						finish(() => reject(err instanceof Error ? err : new Error(String(err))));
					}
				}
			}
		});
		socket.on("error", (err) => finish(() => reject(err)));
		socket.on("close", () => finish(() => reject(new Error("ctl socket closed before response"))));
	});
}
