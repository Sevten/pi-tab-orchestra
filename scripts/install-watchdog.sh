#!/usr/bin/env bash
# install-watchdog.sh — 交付 tab 异常 watchdog 的 systemd user timer 单元文件。
# 本脚本只写单元文件，【不激活】；激活命令见脚本输出，由管家确认后执行。
#
# 覆盖 cron 备选（无 systemd 时）：
#   crontab -e  加一行（5 分钟粒度示例）：
#   */5 * * * * /usr/bin/env node /opt/workspace/coding/pi-project-switcher/scripts/watchdog-run.ts >> ~/.pi/agent/pi-project-switcher/watchdog/cron.log 2>&1

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${HOME}/.config/systemd/user"
SCHED="${PI_PPS_WD_SCHEDULE:-5min}"   # 轮询周期，systemd 时间 span

mkdir -p "$UNIT_DIR" "$(dirname "$HOME/.pi/agent/pi-project-switcher/watchdog/x")"

cat > "$UNIT_DIR/pi-pps-watchdog.service" <<EOF
[Unit]
Description=pi-project-switcher tab watchdog (deterministic, no LLM)

[Service]
Type=oneshot
ExecStart=/usr/bin/env node ${REPO_DIR}/scripts/watchdog-run.ts
# 阈值（分钟）可在此追加 Environment= 行：
# Environment=PI_PPS_WD_QUESTION_MIN=30
# Environment=PI_PPS_WD_SILENT_MIN=45
# Environment=PI_PPS_WD_CMD_MIN=10
# Environment=PI_PPS_WD_COOLDOWN_MIN=60
EOF

cat > "$UNIT_DIR/pi-pps-watchdog.timer" <<EOF
[Unit]
Description=Run pi-project-switcher tab watchdog periodically

[Timer]
OnBootSec=2min
OnUnitActiveSec=${SCHED}
Persistent=false

[Install]
WantedBy=timers.target
EOF

echo "单元文件已写入："
echo "  $UNIT_DIR/pi-pps-watchdog.service"
echo "  $UNIT_DIR/pi-pps-watchdog.timer"
echo
echo "【激活（需人工确认后执行，本脚本未执行）】"
echo "  systemctl --user daemon-reload"
echo "  systemctl --user enable --now pi-pps-watchdog.timer"
echo
echo "【验证】"
echo "  systemctl --user list-timers pi-pps-watchdog.timer"
echo "  PI_PPS_WD_DRY_RUN=1 node ${REPO_DIR}/scripts/watchdog-run.ts"
