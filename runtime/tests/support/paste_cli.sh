#!/usr/bin/env bash
# Credential-free PTY peer. Record exactly one framed payload per Enter.
set -euo pipefail
export LC_ALL=C
stty raw -echo
printf -v bar '─%.0s' {1..80}
composer() {
  printf '\033[2J\033[H%s\r\n❯ %s\r\n%s\r\n' "$bar" "${1:-}" "$bar"
}
composer
start=$'\033[200~'
end=$'\033[201~'
payload=''
pending=''
pasting=false
while IFS= read -r -N 1 c; do
  if $pasting; then
    pending+="$c"
    if [[ "$pending" == *"$end" ]]; then
      payload=${pending:0:${#pending}-${#end}}
      pending=''
      pasting=false
      newlines=${payload//[!$'\n']/}
      suffix=''
      if [[ -n "$newlines" ]]; then
        suffix=" +${#newlines} lines"
      fi
      composer "[Pasted text #1${suffix}]"
    fi
  elif [[ "$c" == $'\r' || "$c" == $'\n' ]]; then
    # Bash's terminal read can map the Enter CR to LF.
    printf '%s' "$payload" >> accepted.bin
    printf '1' >> enters
    payload=''
    composer
  else
    pending+="$c"
    if [[ "$pending" == "$start" ]]; then
      pending=''
      pasting=true
    elif [[ "$start" != "$pending"* ]]; then
      printf 'input must use explicit paste framing: %q' "$c" >&2
      exit 1
    fi
  fi
done
