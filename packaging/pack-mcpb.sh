#!/bin/sh
# Packs the four released builds into one .mcpb (an MCP bundle: https://github.com/modelcontextprotocol/mcpb).
#   packaging/pack-mcpb.sh 1.0.1 <folder with browser-octopus-1.0.1-*.tar.gz> <out.mcpb>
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
cp "$here/start.sh" "$d/server/start.sh"
cp "$here/../extension/icons/icon-128.png" "$d/icon.png"
cp "$here/../LICENSE" "$d/"
sed "s/@VERSION@/$v/" "$here/mcpb.json" > "$d/manifest.json"
chmod 755 "$d"/server/*
rm -f "$out"
(cd "$d" && zip -qr "$out" .)
