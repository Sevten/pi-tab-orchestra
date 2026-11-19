/**
 * 前台门禁（2026-11-19 用户实证单）：ticker 的定时/判变看板注入（idle 线）只在
 * 「本窗是前台激活窗 且 所属 session 被 attach」时触发。用户实证：steward 窗切
 * 后台后扩展仍周期性推送变化看板——无人看也在烧 token、刷屏会话史。
 *
 * 范围边界（任务书拍板）：
 * - 只管 ticker 的定时线（pushBoard source="idle"）；S1 真人输入搭便车线不受影响
 *   （真人能输入说明有人在看）；watchdog 异常告警线不变。
 * - 非 tmux 托管形态（进程不在 tmux 里，无窗可看）→ 不注入（无人可看）。
 * - detach 状态 → 不注入。
 * - 手动打开的窗/自动认领窗同判（都按本进程 TMUX_PANE 所在窗的现实状态判，不区分来路）。
 * - tmux 探测失败（命令失败/找不到本窗）→ 保守不注入（留痕，变化不丢：基线不动，
 *   回前台后下一 tick 照常带出）。
 *
 * 判定数据：tmux list-windows -a -F '#{pane_id}\t#{window_active}\t#{session_attached}'，
 * 按本进程 TMUX_PANE 定位所在窗。session_attached 在 multi-user/嵌套 tmux 下任一
 * client attach 即为 1（tmux 语义：#{session_attached} = attached client 数）。
 *
 * 逃生口：PI_PPS_FOREGROUND_GATE=off 整线退役（向后兼容老部署，默认 on）。
 */

/** 前台探测的 list-windows 输出格式（pane_id 定位 + 两判据）。 */
export const FOREGROUND_LIST_FORMAT = "#{pane_id}\t#{window_active}\t#{session_attached}";

/** PI_PPS_FOREGROUND_GATE 环境变量名（off = 门禁退役）。 */
export const FOREGROUND_GATE_ENV_VAR = "PI_PPS_FOREGROUND_GATE";

export interface ForegroundProbe {
	/** 进程是否在 tmux 里（TMUX env 存在）。false → 无窗可看，不注入。 */
	insideTmux: boolean;
	/** list-windows 输出里是否找到本进程 TMUX_PANE 所在窗。false → 探测失败，保守不注入。 */
	found: boolean;
	/** 本窗是否前台激活窗（window_active=1）。 */
	windowActive: boolean;
	/** 所属 session 是否被 attach（session_attached ≥ 1）。 */
	sessionAttached: boolean;
}

/**
 * 解析 list-windows -a 输出，按 paneId 定位本窗。
 * 纯函数：输出为空/无匹配行 → found:false（探测失败口径）。
 */
export function parseForegroundProbe(output: string, paneId: string | undefined): ForegroundProbe {
	if (!paneId) return { insideTmux: true, found: false, windowActive: false, sessionAttached: false };
	for (const line of output.split("\n")) {
		const cols = line.split("\t");
		if (cols.length < 3) continue;
		if (cols[0] !== paneId) continue;
		return { insideTmux: true, found: true, windowActive: cols[1] === "1", sessionAttached: Number(cols[2] ?? "0") >= 1 };
	}
	return { insideTmux: true, found: false, windowActive: false, sessionAttached: false };
}

export interface ForegroundGateDecision {
	allow: boolean;
	/** 否决理由（留痕进 wake-gate；放行时为 "foreground"）。 */
	reason: string;
}

/**
 * 门禁真值表（纯函数，node:test 覆盖）：
 * - env off → 放行（逃生口）；
 * - 非 tmux → 否决 no-tmux；
 * - 探测失败（窗没了/tmux 命令失败）→ 否决 probe-failed；
 * - detach → 否决 detached；
 * - 后台窗（window_active=0）→ 否决 background；
 * - 前台且 attach → 放行。
 */
export function foregroundGateDecision(probe: ForegroundProbe, env: Record<string, string | undefined> = process.env): ForegroundGateDecision {
	if ((env[FOREGROUND_GATE_ENV_VAR] ?? "").toLowerCase() === "off") return { allow: true, reason: "foreground:off" };
	if (!probe.insideTmux) return { allow: false, reason: "no-tmux" };
	if (!probe.found) return { allow: false, reason: "probe-failed" };
	if (!probe.sessionAttached) return { allow: false, reason: "detached" };
	if (!probe.windowActive) return { allow: false, reason: "background" };
	return { allow: true, reason: "foreground" };
}
