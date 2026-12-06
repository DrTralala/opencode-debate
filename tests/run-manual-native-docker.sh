#!/bin/sh
# From the repository root. Nothing is mounted or installed on the host.
set -eu
tar -cf - package.json package-lock.json LICENSE README.md config.example.yaml index.ts src scripts tests |
  docker run --rm --init -i --user node --cap-drop ALL --security-opt no-new-privileges node:24.15.0-bookworm sh -ec '
    mkdir -p /tmp/repo /tmp/opencode
    tar -xf - -C /tmp/repo
    cd /tmp/repo
    npm ci --no-audit --no-fund
    npm install --prefix /tmp/probe-host --no-audit --no-fund opencode-ai@1.19.4
    npm install --prefix /tmp/probe-seed --no-audit --no-fund @opencode-ai/plugin@1.19.4
    chmod u+x tests/fixtures/container-host.sh
    OPENCODE_BIN=/tmp/repo/tests/fixtures/container-host.sh OPENCODE_MANUAL_NATIVE_TEST=1 node --test tests/manual-debate-native.test.ts
  '
