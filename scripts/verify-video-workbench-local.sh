#!/usr/bin/env bash
# Stage 0 probe for a user-installed FFmpeg pair. Keeps synthetic outputs for playback review.
set -euo pipefail

if [[ "$#" -ne 2 || "$1" != /* || "$2" != /* || ! -x "$1" || ! -x "$2" ]]; then
  echo 'usage: bash scripts/verify-video-workbench-local.sh /absolute/ffmpeg /absolute/ffprobe' >&2
  exit 2
fi

ffmpeg_bin="$1"
ffprobe_bin="$2"
umask 077
evidence_dir="$(mktemp -d "${TMPDIR:-/tmp}/octopus-video-workbench.XXXXXXXX")"
evidence_dir="$(cd "$evidence_dir" && pwd -P)"
echo "Evidence directory: $evidence_dir"
cd "$evidence_dir"

ffmpeg() {
  env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin TMPDIR="$evidence_dir" "$ffmpeg_bin" -nostdin "$@"
}

ffprobe() {
  env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin TMPDIR="$evidence_dir" "$ffprobe_bin" "$@"
}

printf 'OS: %s %s\n' "$(uname -s)" "$(uname -m)" > environment.txt
shasum -a 256 "$ffmpeg_bin" "$ffprobe_bin" >> environment.txt
ffmpeg -version >> environment.txt
ffprobe -version >> environment.txt
ffmpeg -hide_banner -filters > filters.txt 2>&1

cat > '中文 字幕.srt' <<'SRT'
1
00:00:00,200 --> 00:00:03,800
小绿鲸｜公益活动回顾：你好，世界！
SRT
ffprobe -v error -show_entries stream=codec_name -of csv=p=0 '中文 字幕.srt' |
  awk '$0 == "subrip" { valid=1 } END { exit !valid }'

encode_shot() {
  local size="$1" color="$2" seconds="$3" output="$4"
  ffmpeg -hide_banner -loglevel error \
    -f lavfi -i "color=c=${color}:s=${size}:r=24:d=${seconds}" \
    -f lavfi -i "sine=frequency=523:sample_rate=48000:duration=${seconds}" \
    -c:v h264_videotoolbox -allow_sw 0 -c:a aac "$output"
}

verify_export() {
  local file="$1" video="$2"
  ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,width,height \
    -of csv=p=0 "$file" | awk -v expected="$video" '$0 == expected { valid=1 } END { exit !valid }'
  ffprobe -v error -select_streams a:0 -show_entries stream=codec_name \
    -of csv=p=0 "$file" | awk '$0 == "aac" { valid=1 } END { exit !valid }'
  ffprobe -v error -show_entries format=duration -of csv=p=0 "$file" |
    awk '$1 >= 30 && $1 <= 45 { valid=1 } END { exit !valid }'
  ffmpeg -hide_banner -v error -xerror -i "$file" -f null -
}

render_pair() {
  local size="$1" expected="$2" name="$3"
  encode_shot "$size" '0x176151' 16 '镜头 一.mp4'
  encode_shot "$size" '0x36536D' 16 '镜头 二.mp4'
  printf "file '镜头 一.mp4'\nfile '镜头 二.mp4'\n" > clips.txt
  ffmpeg -hide_banner -loglevel error -f concat -safe 0 -protocol_whitelist file \
    -i clips.txt -f lavfi -i 'sine=frequency=196:sample_rate=48000:duration=32' \
    -filter_complex '[0:a][1:a]amix=inputs=2:duration=first:weights=1 0.15[a]' \
    -map 0:v -map '[a]' -c:v copy -c:a aac -movflags +faststart "$name"
  verify_export "$name" "$expected"
  rm '镜头 一.mp4' '镜头 二.mp4'
  echo "PASS: $name ($expected, AAC, playable, 30–45 s)"
}

render_pair 1280x720 h264,1280,720 '公益回顾 横版.mp4'
render_pair 720x1280 h264,720,1280 '公益回顾 竖版.mp4'

if grep -Eq '[[:space:]]subtitles[[:space:]]+V->V' filters.txt &&
   grep -Eq '[[:space:]]ass[[:space:]]+V->V' filters.txt; then
  ffmpeg -hide_banner -loglevel verbose -i '公益回顾 横版.mp4' \
    -vf "subtitles=filename=中文 字幕.srt:force_style='FontName=PingFang SC'" \
    -ss 1 -frames:v 1 '中文字幕 抽帧.png' > subtitles.log 2>&1
  ffmpeg -hide_banner -loglevel error -i '公益回顾 横版.mp4' -ss 1 \
    -frames:v 1 '无字幕 对照.png'
  if cmp -s '中文字幕 抽帧.png' '无字幕 对照.png'; then
    echo 'FAIL: the subtitle filter did not change the frame' >&2
    exit 1
  fi
  grep -E 'fontselect' subtitles.log
  echo 'CHECK: inspect 中文字幕 抽帧.png for Chinese glyphs and punctuation'
else
  echo 'UNAVAILABLE: libass filters missing. Verified MP4 plus separate SRT fallback.'
fi

if grep -Eq '[[:space:]]sidechaincompress[[:space:]]+AA->A' filters.txt &&
   grep -Eq '[[:space:]]loudnorm[[:space:]]+A->A' filters.txt; then
  ffmpeg -hide_banner -loglevel error \
    -i '公益回顾 横版.mp4' -f lavfi -i 'sine=frequency=196:sample_rate=48000:duration=6' \
    -filter_complex '[0:a]asplit=2[voice][side];[1:a][side]sidechaincompress[bgm];[voice][bgm]amix=duration=shortest,loudnorm[a]' \
    -map '[a]' -t 6 -c:a aac '压低配乐.m4a'
  ffmpeg -hide_banner -v error -xerror -i '压低配乐.m4a' -f null -
  echo 'PASS: ducking and loudness filters produced decodable audio'
else
  echo 'UNAVAILABLE: ducking or loudness filter missing. Fixed-gain mix passed.'
fi

shasum -a 256 ./*.mp4 ./*.srt > output-sha256.txt
