/**
 * seat-gate 连续拒绝可见性（2026-11-20 拍板四项之④，信息层）。
 *
 * 背景：seat 门禁（idleSeatGate/supervisionSeatGate）按 sessionId 匹配 registry
 * 行；裸行（无 sessionId，2026-11-20 registry 清账事故遗留）匹配失败 → 三张监督
 * 面同失且拒绝只落 wake-gate 事件，用户侧无可见提示。①②修复根因后此场景应不再
 * 发生，但可见性兜底仍要：连续拒绝 ≥N 次（默认 5，PI_PPS_SEAT_GATE_VISIBILITY_N
 * 可配）时给一行状态栏/debug 提示（如「监督面失效：本席无席位身份，考虑 /seat」）。
 *
 * 红线：信息层，**永不进 watchdog 告警**——不写 wd 事件、不走邮箱唤醒。
 */

export const SEAT_GATE_VISIBILITY_ENV_VAR = "PI_PPS_SEAT_GATE_VISIBILITY_N";
export const SEAT_GATE_VISIBILITY_DEFAULT_N = 5;

export const SEAT_GATE_VISIBILITY_HINT =
	"监督面失效：本席无席位身份，看板注入/预算提醒已被 seat 门禁连续拒绝 —— 考虑在窗内执行 /seat 认领席位（或重启会话触发自证回填）。";

/** 阈值解析（env 可配；非法值回退默认 5；0/负 = 关闭可见性）。 */
export function resolveSeatGateVisibilityN(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[SEAT_GATE_VISIBILITY_ENV_VAR]);
	if (!Number.isFinite(n)) return SEAT_GATE_VISIBILITY_DEFAULT_N;
	return n <= 0 ? 0 : Math.floor(n);
}

/**
 * 连续拒绝计数器（纯状态机）：门禁拒绝分支每次调用 record，允许分支 reset。
 * 达阈返回提示文本一次（reached=true），此后同阈值重复到达不再重复提示
 * （节流：换新拒绝段才再提示）——信息层不刷屏。
 */
export class SeatGateVisibilityCounter {
	private streak = 0;
	private readonly n: number;

	constructor(n: number = resolveSeatGateVisibilityN()) {
		this.n = n;
	}

	/** 门禁拒绝分支调用。返回本次是否该提示（达阈且本段未提示过）。 */
	record(): { reached: boolean; streak: number } {
		this.streak += 1;
		if (this.n <= 0) return { reached: false, streak: this.streak };
		if (this.streak === this.n) {
			// 本段首次达阈提示一次；同段内后续拒绝不再重复。
			return { reached: true, streak: this.streak };
		}
		return { reached: false, streak: this.streak };
	}

	/** 门禁放行即复位（问题已消，提示随之消失）。 */
	reset(): void {
		this.streak = 0;
	}

	get count(): number {
		return this.streak;
	}
}
