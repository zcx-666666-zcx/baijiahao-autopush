#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
APP="$ROOT/desktop/build/百家号内容工作台.app"
test -f "$ROOT/local-agent/agent.mjs" || { printf '%s\n' '缺少 local-agent/agent.mjs'; exit 1; }
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/project/local-agent"
cp "$ROOT/desktop/Info.plist" "$APP/Contents/Info.plist"
rsync -a --delete --exclude='node_modules' "$ROOT/local-agent/" "$APP/Contents/Resources/project/local-agent/"
swiftc -parse-as-library -O -framework SwiftUI -framework AppKit "$ROOT/desktop/Sources/BaijiahaoDesktop.swift" -o "$APP/Contents/MacOS/BaijiahaoDesktop"
printf '%s\n' "已构建 $APP"
