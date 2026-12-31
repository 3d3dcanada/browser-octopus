#!/bin/sh
# Packs the released builds into one .mcpb (an MCP bundle: https://github.com/modelcontextprotocol/mcpb).
#   packaging/pack-mcpb.sh 1.0.1 <folder with the downloads of that release> <out.mcpb>
set -eu
v=$1 from=$2
out=$(cd "$(dirname "$3")" && pwd)/$(basename "$3")
here=$(cd "$(dirname "$0")" && pwd)
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
mkdir "$d/server"
for n in linux-x64 linux-arm64 mac-apple-silicon mac-intel; do
  tar -xzOf "$from/browser-octopus-$v-$n.tar.gz" "browser-octopus-$v-$n/browser-octopus" > "$d/server/$n"
done
unzip -p "$from/browser-octopus-$v-windows-x64.zip" "browser-octopus-$v-windows-x64/browser-octopus.exe" > "$d/server/windows-x64.exe"
cp "$here/start.sh" "$d/server/start.sh"
cp "$here/../extension/icons/icon-128.png" "$d/icon.png"
cp "$here/../LICENSE" "$d/"
sed "s/@VERSION@/$v/" "$here/mcpb.json" > "$d/manifest.json"
chmod 755 "$d"/server/*
rm -f "$out"
(cd "$d" && zip -qr "$out" .)
