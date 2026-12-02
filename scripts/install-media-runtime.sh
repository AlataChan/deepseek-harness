#!/usr/bin/env bash
# Record a user-owned FFmpeg prefix for octopus_DSH desktop media.
# Does not copy Homebrew binaries into the app bundle.
set -euo pipefail

dsh_home="${DSH_HOME:-${HOME}/.dsh}"
marker="${dsh_home}/media/user-runtime-home"

# Finder can launch Terminal without the user's Homebrew path.
brew_bin="$(command -v brew || true)"
if [[ -z "$brew_bin" ]]; then
  for candidate in /opt/homebrew/bin/brew /usr/local/bin/brew; do
    if [[ -x "$candidate" ]]; then
      brew_bin="$candidate"
      break
    fi
  done
fi
if [[ -z "$brew_bin" ]]; then
  echo '请先从 https://brew.sh 安装 Homebrew，再双击「设置视频工具」。' >&2
  echo 'Install Homebrew from https://brew.sh, then reopen this setup command.' >&2
  exit 1
fi

if ! prefix="$("$brew_bin" --prefix)"; then
  echo '无法运行 Homebrew。请检查 Homebrew 安装，再打开设置视频工具。' >&2
  echo 'Could not run Homebrew. Check the Homebrew installation and reopen this setup command.' >&2
  exit 1
fi
if [[ "$prefix" != /* ]]; then
  echo 'install-media-runtime: Homebrew did not report an absolute prefix.' >&2
  exit 1
fi
ffmpeg_bin="${prefix}/bin/ffmpeg"
ffprobe_bin="${prefix}/bin/ffprobe"
if [[ ! -x "$ffmpeg_bin" || ! -x "$ffprobe_bin" ]]; then
  "$brew_bin" install ffmpeg
fi

if [[ ! -x "${ffmpeg_bin}" || ! -x "${ffprobe_bin}" ]]; then
  echo "install-media-runtime: ${ffmpeg_bin} or ${ffprobe_bin} is missing." >&2
  exit 1
fi

mkdir -p "${dsh_home}/media"
tmp_marker="$(mktemp "${marker}.XXXXXX")"
printf '%s\n' "$prefix" > "$tmp_marker"
mv -f "$tmp_marker" "$marker"
echo "install-media-runtime: wrote ${marker} -> ${prefix}"
