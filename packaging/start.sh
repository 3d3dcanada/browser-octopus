#!/bin/sh
# Starts the build for this computer.
d=$(dirname "$0")
case "$(uname -s) $(uname -m)" in
  "Linux x86_64") b=linux-x64 ;;
  "Linux aarch64" | "Linux arm64") b=linux-arm64 ;;
  "Darwin arm64") b=mac-apple-silicon ;;
  "Darwin x86_64") b=mac-intel ;;
  *) echo "Browser Octopus runs on Linux and macOS, not on $(uname -s) $(uname -m)." >&2; exit 1 ;;
esac
[ -x "$d/$b" ] || chmod +x "$d/$b"
exec "$d/$b" "$@"
