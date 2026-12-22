#!/bin/sh
set -eu

architecture="${1:-}"
if [ "$architecture" != "amd64" ] && [ "$architecture" != "arm64" ] && [ "$architecture" != "multi" ]; then
  echo "usage: remote-buildx.sh amd64|arm64|multi [docker buildx build arguments]" >&2
  exit 64
fi
shift

tls_dir="${OMB_BUILDX_TLS_DIR:-/var/run/secrets/openmausbot/buildx}"
amd64_endpoint="${OMB_BUILDX_AMD64_ENDPOINT:-tcp://openmausbot-builder-amd64.delorean.svc.cluster.local:1234}"
arm64_endpoint="${OMB_BUILDX_ARM64_ENDPOINT:-tcp://openmausbot-builder-arm64.delorean.svc.cluster.local:1234}"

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

create_builder() {
  docker buildx create \
    --name openmausbot-remote \
    --driver remote \
    --driver-opt "cacert=$tls_dir/ca.crt" \
    --driver-opt "cert=$tls_dir/tls.crt" \
    --driver-opt "key=$tls_dir/tls.key" \
    "$@"
}

case "$architecture" in
  amd64)
    create_builder "$amd64_endpoint"
    platform=linux/amd64
    ;;
  arm64)
    create_builder "$arm64_endpoint"
    platform=linux/arm64
    ;;
  multi)
    create_builder "$amd64_endpoint"
    create_builder --append "$arm64_endpoint"
    platform=linux/amd64,linux/arm64
    ;;
esac

docker buildx build --builder openmausbot-remote --platform "$platform" "$@"
