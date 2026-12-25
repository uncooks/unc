#!/usr/bin/env bash
# Credential-free resumed Claude peer. Repaints a replayed sign-in banner above
# an empty composer, echoes typed input, and answers Enter per mode:
#   signed_in  empty composer, then (after `release`) a turn: spinner, session
#              log Start and reply
#   immediate  a fresh identical banner and an empty composer in one repaint
#   delayed    empty composer, then (after `release`) a fresh identical banner
# Every answer is also written to the session log; nothing paints a signed-out
# footer.
set -euo pipefail
export LC_ALL=C
mode=$1
jsonl=$2
stty raw -echo
printf -v bar '─%.0s' {1..80}
banner='  ⎿  Not logged in · Please run /login'
composer_at() {
  printf '\033[%d;1H\033[J%s\r\n❯ %s\r\n%s\r\n' "$1" "$bar" "${2:-}" "$bar"
}
wait_release() {
  while [[ ! -e release ]]; do sleep 0.02; done
}
printf '\033[2J\033[H❯ old task\r\n%s\r\n' "$banner"
composer_at 3
# What Claude appends for a turn it answers with the sign-in banner.
log_signed_out() {
  local now
  now=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
  printf '{"type":"user","timestamp":"%s","message":{"role":"user","content":"%s"}}\n' "$now" "$1" >> "$jsonl"
  printf '{"type":"assistant","timestamp":"%s","isApiErrorMessage":true,"error":"authentication_failed","message":{"role":"assistant","model":"<synthetic>","content":[{"type":"text","text":"Not logged in · Please run /login"}],"stop_reason":"stop_sequence","usage":{"input_tokens":0,"output_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}\n' "$now" >> "$jsonl"
}
typed=''
while IFS= read -r -N 1 c; do
  if [[ "$c" == $'\r' || "$c" == $'\n' ]]; then
    printf '1' >> enters
    case "$mode" in
      signed_in)
        printf '\033[3;1H\033[J❯ %s\r\n' "$typed"
        composer_at 4
        wait_release
        printf '\033[4;1H\033[J✶ Thinking… (1s)\r\n'
        composer_at 5
        printf '{"type":"user","message":{"role":"user","content":"%s"}}\n' "$typed" >> "$jsonl"
        printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"OK"}],"stop_reason":"end_turn"}}\n' >> "$jsonl"
        printf '\033[4;1H\033[J⏺ OK\r\n'
        composer_at 5
        ;;
      immediate)
        printf '\033[3;1H\033[J❯ %s\r\n%s\r\n' "$typed" "$banner"
        composer_at 5
        log_signed_out "$typed"
        ;;
      delayed)
        printf '\033[3;1H\033[J❯ %s\r\n' "$typed"
        composer_at 4
        wait_release
        printf '\033[4;1H\033[J%s\r\n' "$banner"
        composer_at 5
        log_signed_out "$typed"
        ;;
    esac
    typed=''
  else
    typed+="$c"
    composer_at 3 "$typed"
  fi
done
