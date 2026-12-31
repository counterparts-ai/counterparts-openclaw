#!/bin/sh
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Resonant Ventures LLC
#
# One command for the tests.
#
#   scripts/test.sh          builds, then the unit tests: a fake MCP server, no OpenClaw, no
#                            network once TypeScript is installed. Any Node from 20 on.
#   scripts/test.sh --real   the unit tests plus the real-path test: OpenClaw itself and a real
#                            counterparts-mcp on a temporary folder, with a fake model. Needs the
#                            Node OpenClaw needs (24.16+; name it with OPENCLAW_NODE if it is
#                            not the `node` on PATH). The first run downloads openclaw at a
#                            pinned version into .real-path/ (about 650 MB), unless
#                            OPENCLAW_PACKAGE names an installed copy; and the counterparts npm
#                            package, unless counterparts-mcp is on PATH.
#
# Every test makes and removes its own temporary home and memory folder (CP_TEST_KEEP=1 and
# REAL_PATH_KEEP=1 keep them, for a look). None opens ~/.counterparts, and the real-path test
# gives OpenClaw a temporary home, state folder, config file and workspace on every run.
set -eu
cd "$(dirname "$0")/.."

# The OpenClaw release the real-path test runs against (its plugin API is experimental:
# bump on purpose, with openclaw.build.openclawVersion in package.json).
OPENCLAW_VERSION="${OPENCLAW_VERSION:-2026.12.25}"

[ -x node_modules/.bin/tsc ] || npm install --no-audit --no-fund
node_modules/.bin/tsc -p .

REAL=""
if [ "${1:-}" = "--real" ]; then
    REAL=1
    shift
fi
node --test "$@" tests/*.test.mjs
[ -n "$REAL" ] || exit 0

NODE_REAL="${OPENCLAW_NODE:-node}"
if ! "$NODE_REAL" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>24||(a===24&&b>=16)?0:1)'; then
    echo "The real-path test needs Node 24.16 or later (OpenClaw does). Set OPENCLAW_NODE to one." >&2
    exit 1
fi
if [ -z "${OPENCLAW_PACKAGE:-}" ]; then
    WORK="$(pwd)/.real-path"
    OPENCLAW_PACKAGE="$WORK/node_modules/openclaw"
    if [ "$(cat "$WORK/openclaw-version" 2>/dev/null || true)" != "$OPENCLAW_VERSION" ]; then
        mkdir -p "$WORK/home"
        [ -f "$WORK/package.json" ] || echo '{"name":"real-path","private":true}' > "$WORK/package.json"
        # Scripts off and a temporary home: installing runs nothing of OpenClaw's and leaves
        # nothing in the real home.
        (cd "$WORK" && HOME="$WORK/home" PATH="$(dirname "$(command -v "$NODE_REAL")"):$PATH" \
            npm install "openclaw@$OPENCLAW_VERSION" --ignore-scripts --no-audit --no-fund)
        echo "$OPENCLAW_VERSION" > "$WORK/openclaw-version"
    fi
fi
export OPENCLAW_PACKAGE
exec "$NODE_REAL" tests/real/real-path.mjs
