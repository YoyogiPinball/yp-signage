#!/bin/bash
# MagicMirror 起動（表示機の GNOME/XWayland 画面に表示）。
# ssh 越しに起動しても死なないよう、user の transient service として起動する。
#   従来の nohup 起動は、ssh セッション終了時に logind(KillUserProcesses=yes) が
#   セッションごと SIGTERM するため、起動直後に殺されていた。systemd-run --user で
#   ssh セッションの scope から切り離し、user manager 配下で常駐させる。
# 使い方: bash ~/run/mm-start.sh   （手元からは ssh <表示機> 'bash ~/run/mm-start.sh'）
# 一時上書き（任意）: 表示倍率・モニター・GPU 描画と、下の OVERRIDABLE に
# 載っている変数は、呼び出し側の環境変数を優先する。
#   例: SIGNAGE_DEMO=true bash ~/run/mm-start.sh
#       SIGNAGE_OSHI_COLS=3 bash ~/run/mm-start.sh
#       SIGNAGE_DEVICE_SCALE_FACTOR=1.25 bash ~/run/mm-start.sh
#       SIGNAGE_MONITOR=HDMI-1 bash ~/run/mm-start.sh
# 指定された変数だけを渡すのが要点。空文字で渡すと「変数が存在する」扱いになり、
# 既存の環境変数を上書きしない process.loadEnvFile() の仕様で .env 側の値が読まれなくなる。
set -e

XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XDG_RUNTIME_DIR
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
DISPLAY_ID="${DISPLAY:-:0}"
# shellcheck source=mm-display.sh
. "$(dirname "$0")/mm-display.sh"
if ! XAUTH="$(signage_xauth "$DISPLAY_ID")"; then
	echo "エラー: 画面 $DISPLAY_ID に接続できません。GNOME にログインしているか確認してください" >&2
	exit 1
fi

# Electron の倍率はアプリ起動前に Chromium の引数へ渡す必要があるため、config.js ではなく
# ここで .env を読む。ファイル自体は source せず、正の数だけを設定値として受け付ける。
DEVICE_SCALE_FACTOR="${SIGNAGE_DEVICE_SCALE_FACTOR:-}"
if [ -z "$DEVICE_SCALE_FACTOR" ] && [ -f "$HOME/MagicMirror/.env" ]; then
	DEVICE_SCALE_FACTOR="$(sed -n 's/^[[:space:]]*SIGNAGE_DEVICE_SCALE_FACTOR[[:space:]]*=[[:space:]]*\([0-9][0-9.]*\)[[:space:]]*\(#.*\)\?$/\1/p' "$HOME/MagicMirror/.env" | tail -1)"
fi
if [[ ! "$DEVICE_SCALE_FACTOR" =~ ^(0\.[0-9]*[1-9][0-9]*|[1-9][0-9]*(\.[0-9]+)?)$ ]]; then
	DEVICE_SCALE_FACTOR=1
fi

# MagicMirror は config.js が .env を読む前に GPU 描画を使うか決める。
# 未指定ならサービスに値を渡さず、表示機の従来の起動設定に従う。
GPU_ENABLED="${ELECTRON_ENABLE_GPU:-}"
if [ -z "$GPU_ENABLED" ] && [ -f "$HOME/MagicMirror/.env" ]; then
	GPU_ENABLED="$(sed -n 's/^[[:space:]]*ELECTRON_ENABLE_GPU[[:space:]]*=[[:space:]]*\([01]\)[[:space:]]*\(#.*\)\?$/\1/p' "$HOME/MagicMirror/.env" | tail -1)"
fi

# 出すモニターも窓を作る前に決める必要があるため、ここで .env を読む。
# 止める前に決めておき、見つからなければ動いているサイネージを止めずに終える。
MONITOR="${SIGNAGE_MONITOR:-}"
if [ -z "$MONITOR" ] && [ -f "$HOME/MagicMirror/.env" ]; then
	MONITOR="$(sed -n 's/^[[:space:]]*SIGNAGE_MONITOR[[:space:]]*=[[:space:]]*\([A-Za-z0-9_-]*\)[[:space:]]*\(#.*\)\?$/\1/p' "$HOME/MagicMirror/.env" | tail -1)"
fi
if ! TARGET="$(DISPLAY="$DISPLAY_ID" XAUTHORITY="$XAUTH" signage_monitor "${MONITOR:-auto}")"; then
	exit 1
fi
# Electron の座標は XWayland の画素を倍率で割った値になる。窓が隣の画面へはみ出さないよう、
# 位置は切り上げ、大きさは切り捨てる。
read -r TARGET_NAME WINDOW_X WINDOW_Y WINDOW_W WINDOW_H < <(echo "$TARGET" | awk -v f="$DEVICE_SCALE_FACTOR" '
	function up(v) { return (v / f == int(v / f)) ? v / f : int(v / f) + 1 }
	{ print $1, up($2), up($3), int($4 / f), int($5 / f) }')

# 既存を停止（サービス版・旧nohup版どちらも）
systemctl --user stop magicmirror.service 2>/dev/null || true
systemctl --user reset-failed magicmirror.service 2>/dev/null || true
pkill -f "js/electron.js" 2>/dev/null || true
sleep 1

# コマンド行で一時的に上書きできる変数。ここに足せば引き渡す対象が増える。
# 値が入っているものだけを渡す（空文字で渡さない。冒頭のコメント参照）。
# SIGNAGE_IMAGE_DIR と SIGNAGE_SLIDE_INTERVAL も渡せるようにしてある。少数の画像を入れた
# フォルダを短い間隔で回せば、末尾の挙動（最後で止まる・壊れ画像を飛ばす）を数十秒で確かめられる。
# 本番のフォルダ（数千枚・1枚60秒）では末尾まで送れないため、確認のたびにここが要る。
OVERRIDABLE=(SIGNAGE_DEMO SIGNAGE_OSHI_COLS SIGNAGE_OSHI_NOW SIGNAGE_ORDER_MODE SIGNAGE_REPEAT_MODE SIGNAGE_IMAGE_DIR SIGNAGE_SLIDE_INTERVAL SIGNAGE_LOG_PATH)
EXTRA_ENV=()
if [[ "$GPU_ENABLED" == 1 || "$GPU_ENABLED" == 0 ]]; then
	EXTRA_ENV+=(--setenv="ELECTRON_ENABLE_GPU=$GPU_ENABLED")
fi
for v in "${OVERRIDABLE[@]}"; do
	if [ -n "${!v:-}" ]; then
		EXTRA_ENV+=(--setenv="$v=${!v}")
	fi
done

# Electron を X11(XWayland) 固定で常駐起動。WAYLAND_DISPLAY を空にして Wayland を掴ませない。
# GNOME/XWayland の再起動後に Electron が表示倍率を 2 と誤認することがあるため、
# .env で指定した倍率（未設定・不正値なら 1）に固定する。
systemd-run --user \
	--unit=magicmirror \
	--description="MagicMirror signage" \
	--working-directory="$HOME/MagicMirror" \
	--setenv=DISPLAY="$DISPLAY_ID" \
	--setenv=XAUTHORITY="$XAUTH" \
	--setenv=WAYLAND_DISPLAY= \
	--setenv=SIGNAGE_WINDOW_X="$WINDOW_X" \
	--setenv=SIGNAGE_WINDOW_Y="$WINDOW_Y" \
	--setenv=SIGNAGE_WINDOW_WIDTH="$WINDOW_W" \
	--setenv=SIGNAGE_WINDOW_HEIGHT="$WINDOW_H" \
	"${EXTRA_ENV[@]}" \
	"$HOME/MagicMirror/node_modules/.bin/electron" js/electron.js --ozone-platform=x11 --force-device-scale-factor="$DEVICE_SCALE_FACTOR" --disable-http-cache

echo "MagicMirror起動（user service: magicmirror）→ $TARGET_NAME"
echo "  ログ:   journalctl --user -u magicmirror -f"
echo "  状態:   systemctl --user status magicmirror"
echo "  止める: bash ~/run/mm-stop.sh"
