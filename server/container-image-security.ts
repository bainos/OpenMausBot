export const LINUX_WHEELS = {
  x86_64: {
    url: "https://files.pythonhosted.org/packages/3b/b0/97f6d8828b8a6ca3649ad7150ddbc23addde56f014c9bd407876484ecb8d/cua_driver-0.37.0-py3-none-manylinux_2_31_x86_64.whl",
    sha256: "e530ee36226d99516ef7ec696ba31d516e487ae5e5effdd5e2610c56af3eee19",
  },
  aarch64: {
    url: "https://files.pythonhosted.org/packages/dc/33/81e2531353837f80358fbf56629a74f50d7f097af4b5f67626b0afce2d61/cua_driver-0.37.0-py3-none-manylinux_2_31_aarch64.whl",
    sha256: "1a0103fd7fa5e9d51ee3ce26d502eb4187702282b3f4bcf1e9c09c6ce9f9d558",
  },
} as const;

export const FFMPEG_BUILD_DOCKERFILE = `FROM debian:trixie-slim@sha256:353279db7fe205451ab3aaf24621c31ce51c344b72fc8a1e9e8003dc03833747 AS ffmpeg-build
RUN set -eux; \\
    apt-get update; \\
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends build-essential ca-certificates curl xz-utils pkg-config nasm libx264-dev libxcb1-dev zlib1g-dev; \\
    curl -fsSL 'https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz' -o /tmp/ffmpeg.tar.xz; \\
    echo '8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac  /tmp/ffmpeg.tar.xz' | sha256sum -c -; \\
    tar -xJf /tmp/ffmpeg.tar.xz -C /tmp; \\
    cd /tmp/ffmpeg-8.1.4; \\
    ./configure \\
      --prefix=/opt/ffmpeg \\
      --disable-debug \\
      --disable-doc \\
      --disable-ffplay \\
      --disable-ffprobe \\
      --disable-autodetect \\
      --disable-network \\
      --disable-shared \\
      --enable-static \\
      --enable-gpl \\
      --enable-libx264 \\
      --enable-libxcb \\
      --enable-demuxer=x11grab \\
      --enable-zlib \\
      --enable-protocol=file \\
      --enable-muxer=mp4 \\
      --enable-encoder=libx264 \\
      --enable-filter=scale \\
      --enable-filter=format \\
      --enable-filter=fps; \\
    make -j2; \\
    make install; \\
    install -D -m 0644 COPYING.GPLv2 /opt/ffmpeg/licenses/COPYING.GPLv2; \\
    install -D -m 0644 LICENSE.md /opt/ffmpeg/licenses/LICENSE.md; \\
    /opt/ffmpeg/bin/ffmpeg -version; \\
    /opt/ffmpeg/bin/ffmpeg -hide_banner -devices 2>&1 | grep -F ' x11grab'; \\
    /opt/ffmpeg/bin/ffmpeg -hide_banner -encoders 2>&1 | grep -F ' libx264'; \\
    /opt/ffmpeg/bin/ffmpeg -hide_banner -muxers 2>&1 | grep -F ' mp4'; \\
    ! ldd /opt/ffmpeg/bin/ffmpeg | grep -E 'libmbed|libcjson|libcurl|libxml2|libavformat|libavdevice'`;

// TigerVNC 1.15 cannot migrate the base image's existing empty ~/.vnc directory; linking the new configuration path also preserves the startup script's log path.
export const MANAGED_RUNTIME_MINIMIZATION_DOCKERFILE = `RUN set -eux; \\
    if [ ! -e /home/cua/.config/tigervnc ]; then ln -s /home/cua/.vnc /home/cua/.config/tigervnc; fi; \\
    chown -h cua:cua /home/cua/.config/tigervnc; \\
    apt-get update; \\
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libfile-readbackwards-perl libx264-164; \\
    DEBIAN_FRONTEND=noninteractive apt-get purge -y ffmpeg curl; \\
    DEBIAN_FRONTEND=noninteractive apt-get autoremove -y --purge; \\
    SUDO_FORCE_REMOVE=yes dpkg --purge --force-depends sudo nodejs libnode115 node-undici node-acorn node-balanced-match node-brace-expansion node-cjs-module-lexer node-corepack node-minimatch node-xtend; \\
    rm -f /etc/sudoers.d/cua; \\
    rm -rf /var/lib/apt/lists/*; \\
    ! command -v ffprobe; \\
    ! command -v curl; \\
    ! command -v sudo; \\
    for package in libmbedcrypto16 libcjson1 libcurl4t64 node-brace-expansion node-minimatch; do \\
      if dpkg-query -W -f='\${db:Status-Abbrev}' "$package" 2>/dev/null | grep -q '^ii'; then echo "unexpected package: $package" >&2; exit 1; fi; \\
    done; \\
    ffmpeg -version; \\
    ffmpeg -hide_banner -devices 2>&1 | grep -F ' x11grab'; \\
    ffmpeg -hide_banner -encoders 2>&1 | grep -F ' libx264'; \\
    ffmpeg -hide_banner -muxers 2>&1 | grep -F ' mp4'
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=6 \\
  CMD /opt/venv/bin/python -c 'import os, urllib.request; urllib.request.urlopen("http://127.0.0.1:" + os.environ["NOVNC_PORT"] + "/vnc.html", timeout=3).read(1)' || exit 1`;
