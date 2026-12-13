#!/bin/sh
# Fail-open POSIX wrapper that resolves `node` even when GUI apps (such as
# Antigravity launched from macOS Finder/LaunchServices) inherit a minimal
# PATH (/usr/bin:/bin). Never exits 127 to block agent tool execution.
SCRIPT="$1"
shift 2>/dev/null || true

NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then
  for cand in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "$HOME"/.local/share/node*/bin/node \
    "$HOME"/.nvm/versions/node/*/bin/node \
    "$HOME"/.volta/bin/node \
    "$HOME"/.fnm/node-versions/*/installation/bin/node \
    "$HOME"/.asdf/shims/node \
    "$HOME"/.mise/shims/node; do
    if [ -x "$cand" ]; then
      NODE_BIN="$cand"
      break
    fi
  done
fi

if [ -n "$NODE_BIN" ] && [ -n "$SCRIPT" ]; then
  exec "$NODE_BIN" "$SCRIPT" "$@"
fi

case "$SCRIPT" in
  *session-start-po*|*compaction-reminder*) printf '{}\n' ;;
  *) printf '{"decision":"allow"}\n' ;;
esac
exit 0
