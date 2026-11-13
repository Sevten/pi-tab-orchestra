#!/usr/bin/env node
/**
 * watchdog 一次性 tick（单 4：版本对齐）。
 *
 * 用途：给 systemd timer / cron 这类**外部调度**一个真实入口（原 user unit 指向
 * 早已不存在的 `/opt/workspace/coding/...` 路径，每 5 分钟失败一次）。
 *
 * 注意：watchdog 的**主路径是扩展内常驻 ticker**（index.ts 的 startWatchdog，
 * 每个 origin pi 进程一份，多进程靠磁盘冷却状态去重）。本脚本只服务外部调度；
 * 两条路径同时启用会产生两个写者（去重状态虽能压掉重复告警，仍不推荐），
 * 所以 systemd timer 默认停用。
 *
 * 版本语义：这是个**新进程**，加载的必然是最新磁盘代码，因此它自己不会「跑旧版」；
 * 「旧进程发旧格式」只可能发生在长期存活的 pi 进程里，由 runWatchdogTick 的
 * 加载版/磁盘版对账 + startWatchdog 自停处理（见 version.ts）。
 */

import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runWatchdogTick } from "../supervision/watchdog.ts";
import { LOADED_CODE_VERSION, WATCHDOG_SIGNAL_KINDS } from "../core/version.ts";

const stateRoot =
	process.env["PI_PROJECT_SWITCHER_STATE_ROOT"] ?? join(homedir(), ".pi", "agent", "pi-project-switcher");
const mailboxDir = process.env["PI_PROJECT_SWITCHER_MAILBOX"] ?? join(stateRoot, "mailbox");
if (!existsSync(stateRoot)) mkdirSync(stateRoot, { recursive: true });

const log = (msg: string): void => {
	if (process.env["PI_PPS_DEBUG"] === "1" || process.env["PI_PPS_DEBUG"] === "true") {
		process.stdout.write(`[watchdog-run] ${msg}\n`);
	}
};
log(`version=${LOADED_CODE_VERSION} signals=[${WATCHDOG_SIGNAL_KINDS.join(",")}] stateRoot=${stateRoot}`);
runWatchdogTick({ stateRoot, mailboxDir, version: LOADED_CODE_VERSION, log });
