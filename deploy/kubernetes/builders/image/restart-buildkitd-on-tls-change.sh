#!/bin/sh
set -eu

tls_dir="${BUILDKIT_TLS_DIR:-/etc/buildkit/tls}"
interval="${BUILDKIT_TLS_WATCH_INTERVAL_SECONDS:-30}"

fingerprint() {
  sha256sum "$tls_dir/ca.crt" "$tls_dir/tls.crt" "$tls_dir/tls.key"
}

current="$(fingerprint)"
while true; do
  sleep "$interval"
  next="$(fingerprint)"
  if [ "$next" != "$current" ]; then
    if pkill -x buildkitd; then
      current="$next"
    fi
  fi
done
