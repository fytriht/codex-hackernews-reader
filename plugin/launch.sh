#!/bin/sh
set -eu

PATH="${PATH:-/usr/bin:/bin}:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
export PATH
plugin_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
server="$plugin_dir/dist/server.cjs"

if [ ! -f "$server" ]; then
  printf '%s\n' 'Run npm run setup from the Hacker News Reader repository to build and install the plugin.' >&2
  exit 1
fi

desktop_resources="/Applications/ChatGPT.app/Contents/Resources"
if [ -z "${HN_CODEX_BIN:-}${CODEX_CLI_PATH:-}${CODEX_APP_RUNTIME_CLI_PATH:-}" ] && [ -x "$desktop_resources/codex-cli/bin/codex" ]; then
  export HN_CODEX_BIN="$desktop_resources/codex-cli/bin/codex"
fi

for runtime in "${CODEX_MCP_NODE_PATH:-}" "${CODEX_ELECTRON_RESOURCES_PATH:-}/cua_node/bin/node" "$desktop_resources/cua_node/bin/node"; do
  if [ -n "$runtime" ] && [ -x "$runtime" ]; then
    exec "$runtime" "$server"
  fi
done
exec node "$server"
