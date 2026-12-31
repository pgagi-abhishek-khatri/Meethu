#!/usr/bin/env bash

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "This script will stop Meethu, remove the installed app, and delete caches, databases, and preferences."
read -r -p "Continue with the full uninstall? [y/N]: " confirm
if [[ ! "$confirm" =~ ^[Yy]$ ]]; then
  echo "Aborted."
  exit 0
fi

remove_target() {
  local target="$1"
  if [[ -e "$target" ]]; then
    echo "Removing $target"
    rm -rf "$target" 2>/dev/null || sudo rm -rf "$target"
  fi
}

echo "Stopping running Meethu/Electron processes..."
pkill -f "Meethu" 2>/dev/null || true
pkill -f "meethu" 2>/dev/null || true
pkill -f "Meethu" 2>/dev/null || true
pkill -f "meethu" 2>/dev/null || true
pkill -f "Electron Helper.*Meethu" 2>/dev/null || true

echo "Removing /Applications/Meethu.app (requires admin)..."
remove_target "/Applications/Meethu.app"
remove_target "/Applications/Meethu.app"

echo "Purging Application Support data..."
remove_target "$HOME/Library/Application Support/Meethu"
remove_target "$HOME/Library/Application Support/meethu"
remove_target "$HOME/Library/Application Support/Meethu-dev"
remove_target "$HOME/Library/Application Support/com.pgagi.meethu"
remove_target "$HOME/Library/Application Support/Meethu"
remove_target "$HOME/Library/Application Support/meethu"
remove_target "$HOME/Library/Application Support/Meethu-dev"
remove_target "$HOME/Library/Application Support/com.meethu"
remove_target "$HOME/Library/Application Support/com.meethu.Meethu"

echo "Removing caches, logs, and saved state..."
remove_target "$HOME/Library/Caches/meethu"
remove_target "$HOME/Library/Caches/com.pgagi.meethu"
remove_target "$HOME/Library/Preferences/com.pgagi.meethu.plist"
remove_target "$HOME/Library/Logs/Meethu"
remove_target "$HOME/Library/Saved Application State/com.pgagi.meethu.savedState"
remove_target "$HOME/Library/Caches/meethu"
remove_target "$HOME/Library/Caches/com.meethu.Meethu"
remove_target "$HOME/Library/Preferences/com.meethu.Meethu.plist"
remove_target "$HOME/Library/Preferences/com.meethu.helper.plist"
remove_target "$HOME/Library/Logs/Meethu"
remove_target "$HOME/Library/Saved Application State/com.meethu.Meethu.savedState"

echo "Cleaning temporary files..."
shopt -s nullglob
for tmp in /tmp/meethu* /tmp/meethu*; do
  remove_target "$tmp"
done
for crash in "$HOME/Library/Application Support/CrashReporter"/Meethu_* "$HOME/Library/Application Support/CrashReporter"/Meethu_*; do
  remove_target "$crash"
done
shopt -u nullglob

read -r -p "Remove downloaded Whisper models and caches (~/.cache/meethu, ~/.cache/whisper)? [y/N]: " wipe_models
if [[ "$wipe_models" =~ ^[Yy]$ ]]; then
  remove_target "$HOME/.cache/meethu"
  remove_target "$HOME/.cache/meethu"
  remove_target "$HOME/.cache/whisper"
  remove_target "$HOME/Library/Application Support/whisper"
  remove_target "$HOME/Library/Application Support/Meethu/models"
  remove_target "$HOME/Library/Application Support/Meethu/models"
fi

ENV_FILE="$PROJECT_ROOT/.env"
if [[ -f "$ENV_FILE" ]]; then
  read -r -p "Remove the local environment file at $ENV_FILE? [y/N]: " wipe_env
  if [[ "$wipe_env" =~ ^[Yy]$ ]]; then
    echo "Removing $ENV_FILE"
    rm -f "$ENV_FILE"
  fi
fi

cat <<'EOF'
macOS keeps microphone, screen recording, and accessibility approvals even after files are removed.
Reset them if you want a truly fresh start:
  tccutil reset Microphone com.pgagi.meethu
  tccutil reset Accessibility com.pgagi.meethu
  tccutil reset ScreenCapture com.pgagi.meethu

Full uninstall complete. Reboot if you removed permissions, then reinstall or run npm scripts on a clean tree.
EOF
