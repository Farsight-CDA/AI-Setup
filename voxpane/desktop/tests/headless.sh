#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build --locked --features integration-test "$@"
out=$(mktemp -d)
cp tests/headless.py tests/colors.webm "$out"
version=$(jq -r .version ../../version.json)
strip -o "$out/voxpane" target/debug/voxpane
cd "$out"
user=()
if [[ $(id -u) == 0 ]]; then
    chown nobody "$out"
    user=(runuser -u nobody --)
fi
# Xvfb has no DRI3. WebKit's accelerated compositor can leave stale shell
# frames on screen after a child view is hidden, even after input is handled.
"${user[@]}" env -i PATH="$PATH" HOME="$out" LANG=C.UTF-8 VOXPANE_VERSION="$version" WEBKIT_DISABLE_COMPOSITING_MODE=1 \
    xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- python3 headless.py
# Keep the files of failed runs only.
cd /
rm -rf "$out"
