#!/bin/sh
set -eu

architecture="${1:-}"
if [ "$architecture" != "amd64" ] && [ "$architecture" != "arm64" ]; then
  echo "usage: remote-buildx.sh amd64|arm64 [docker buildx build arguments]" >&2
  exit 64
fi
shift

tls_dir="${OMB_BUILDX_TLS_DIR:-/var/run/secrets/openmausbot/buildx}"
case "$architecture" in
  amd64) endpoint="${OMB_BUILDX_AMD64_ENDPOINT:-tcp://openmausbot-builder-amd64.delorean.svc.cluster.local:1234}" ;;
  arm64) endpoint="${OMB_BUILDX_ARM64_ENDPOINT:-tcp://openmausbot-builder-arm64.delorean.svc.cluster.local:1234}" ;;
esac

for file in ca.crt tls.crt tls.key; do
  if [ ! -r "$tls_dir/$file" ]; then
    echo "Buildx client credential is not ready: $file is unavailable" >&2
    exit 69
  fi
done

config_dir="$(mktemp -d "${TMPDIR:-/tmp}/openmausbot-buildx.XXXXXXXX")"
cleanup() {
  rm -rf -- "$config_dir"
}
trap cleanup EXIT HUP INT TERM
export DOCKER_CONFIG="$config_dir"

docker buildx create \
  --name openmausbot-remote \
  --driver remote \
  --driver-opt "cacert=$tls_dir/ca.crt" \
  --driver-opt "cert=$tls_dir/tls.crt" \
  --driver-opt "key=$tls_dir/tls.key" \
  "$endpoint"
docker buildx build --builder openmausbot-remote "$@"
