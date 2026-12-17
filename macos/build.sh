#!/bin/bash
# Builds macos/SparkBar.app (menu-bar-only, no Dock icon). Run from anywhere.
set -euo pipefail
cd "$(dirname "$0")"
app=SparkBar.app
rm -rf "$app" && mkdir -p "$app/Contents/MacOS"
swiftc -O -parse-as-library SparkBar.swift -o "$app/Contents/MacOS/SparkBar"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>local.sparkdash.SparkBar</string>
  <key>CFBundleName</key><string>SparkBar</string>
  <key>CFBundleExecutable</key><string>SparkBar</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/><key>NSAllowsArbitraryLoads</key><true/></dict>
</dict></plist>
PLIST
codesign -s - --force "$app"
echo "Built $(pwd)/$app"
