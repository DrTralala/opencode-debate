#!/bin/sh
set -eu
if [ "$1" = serve ]; then
  for cfg in "$XDG_CONFIG_HOME/opencode" "$OPENCODE_CONFIG_DIR"; do
    mkdir -p "$cfg"
    if [ ! -e "$cfg/node_modules" ]; then
      cp -a /tmp/probe-seed/node_modules /tmp/probe-seed/package.json /tmp/probe-seed/package-lock.json "$cfg/"
    fi
  done
  export npm_config_offline=true
  set -- "$@" --print-logs
fi
exec /tmp/probe-host/node_modules/opencode-linux-x64/bin/opencode "$@"
