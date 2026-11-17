#!/usr/bin/env bash
#
# loadgen.sh: the load generator.
#
# Sends GET /api/departures?terminal=<code> at a steady rate, taking the seven
# terminals in turn, and counts the answers.
#
#   tools/loadgen.sh [--rate RATE] [--duration SECONDS] BASE_URL
#
#   tools/loadgen.sh http://localhost:8080                                  default rate, until Ctrl+C
#   tools/loadgen.sh --duration 120 http://waypoint.localtest.me:8080       two minutes, then stop
#   tools/loadgen.sh --rate high --duration 360 http://waypoint.localtest.me:8080
#   tools/loadgen.sh --rate 25 https://waypoint.example.com                 25 requests a second
#
#   RATE       default (10 requests a second), high (800 a second), or a whole
#              number of requests a second from 1 to 2000. Left out: default.
#   SECONDS    how long to send for. Left out: until Ctrl+C.
#   BASE_URL   where Waypoint answers, starting http:// or https://, with no path:
#              the API itself, the front end, or the Gateway in front of both.
#
# At the end, and on Ctrl+C, it prints the total, the failures and the success
# percentage. A request has failed when the answer is not 2xx, or when there is
# no answer within five seconds. Redirects are not followed, so a 301 is a failure.
#
# Exit status: 0 when every request succeeded, 1 when any failed or none was
# sent, 2 when the command line is wrong.
#
# Needs bash and curl.

set -u

DEFAULT_RATE=10       # requests a second for "default"
HIGH_RATE=800         # requests a second for "high"
MAX_RATE=2000
REQUEST_TIMEOUT=5     # seconds before a request counts as "no answer"
CONNECT_TIMEOUT=3
PROGRESS_EVERY=10     # seconds between progress lines
SLOTS_PER_SECOND=20   # above this many a second, requests share connections (see below)

TERMINALS=(LOS-JIB LOS-OSH ABJ-UTK IBA-CHL ENU-HOL PHC-WTL KAN-SBG)

say() { printf 'loadgen: %s\n' "$*"; }
die() { printf 'loadgen: %s\n' "$*" >&2; exit 2; }

usage() {
  cat <<EOF
usage: loadgen.sh [--rate RATE] [--duration SECONDS] BASE_URL

  --rate RATE          default ($DEFAULT_RATE requests a second), high ($HIGH_RATE a second),
                       or a whole number from 1 to $MAX_RATE. Left out: default
  --duration SECONDS   how long to send for. Left out: until Ctrl+C
  BASE_URL             for example http://localhost:8080

Prints the total, the failures and the success percentage at the end, and on Ctrl+C.
EOF
}

# ---- the command line ----

rate_word=default
duration=0
base_url=''

while [ $# -gt 0 ]; do
  case $1 in
    --rate)
      [ $# -ge 2 ] || die "--rate needs a value: default, high, or a number of requests a second"
      rate_word=$2
      shift 2
      ;;
    --rate=*)
      rate_word=${1#--rate=}
      shift
      ;;
    --duration)
      [ $# -ge 2 ] || die "--duration needs a number of seconds"
      duration=$2
      shift 2
      ;;
    --duration=*)
      duration=${1#--duration=}
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      die "unknown option \"$1\" (try --help)"
      ;;
    *)
      [ -z "$base_url" ] || die "one BASE_URL only: got \"$base_url\" and \"$1\""
      base_url=$1
      shift
      ;;
  esac
done

case $rate_word in
  default) rate=$DEFAULT_RATE ;;
  high) rate=$HIGH_RATE ;;
  '' | *[!0-9]*) die "--rate must be default, high, or a whole number from 1 to $MAX_RATE, got \"$rate_word\"" ;;
  *) rate=$((10#$rate_word)) ;;
esac
if [ "$rate" -lt 1 ] || [ "$rate" -gt "$MAX_RATE" ]; then
  die "--rate must be default, high, or a whole number from 1 to $MAX_RATE, got \"$rate_word\""
fi

case $duration in
  '' | *[!0-9]*) die "--duration must be a whole number of seconds, got \"$duration\"" ;;
  *) duration=$((10#$duration)) ;;
esac

if [ -z "$base_url" ]; then
  usage >&2
  exit 2
fi
case $base_url in
  http://?* | https://?*) ;;
  *) die "BASE_URL must start with http:// or https://, got \"$base_url\"" ;;
esac
base_url=${base_url%/}

command -v curl >/dev/null 2>&1 || die "curl is not installed"

# ---- how one second's requests are sent ----
#
# Up to 20 a second, every request is its own curl and its own connection, evenly
# spaced. Above that, the second is cut into 20 slots, and each slot is one curl
# that sends its share of the requests one after another on one connection: a
# process for every request would load this machine more than it loads Waypoint.
# Either way a new slot starts on time whether or not the earlier ones have been
# answered, so a slow Waypoint is sent the same load as a fast one.
#
# When a connection breaks or times out part of the way through a slot, the rest
# of the slot is not sent (--fail-early), and every request in it is counted as
# failed: the one that broke and the ones behind it. Without --fail-early, a
# Waypoint that has stopped answering would leave thousands of requests queued up
# here, each waiting for its timeout.

if [ "$rate" -le "$SLOTS_PER_SECOND" ]; then
  slots=$rate
else
  slots=$SLOTS_PER_SECOND
fi
if [ "$slots" -eq 1 ]; then
  pause=1
else
  pause=$(printf '0.%03d' $((1000 / slots)))
fi

workdir=$(mktemp -d "${TMPDIR:-/tmp}/waypoint-loadgen.XXXXXX") || die "cannot create a temporary directory"
results="$workdir/results"    # one HTTP status code per line, one line per request; 000 is "no answer"
: >"$results"

cleanup() { rm -rf "${workdir:?}"; }
trap cleanup EXIT

# Sends one second's worth: requests number $1 to $1 + rate - 1, counted from the start of the run.
# Sends one slot: the URLs in "$@", one after another on one connection. Writes one
# status code per URL to the results, with 000 for each that got no answer.
send_slot() {
  local codes answered missing
  codes=$(curl -s --fail-early --max-time "$REQUEST_TIMEOUT" --connect-timeout "$CONNECT_TIMEOUT" \
    -w '%{http_code}\n' "$@" 2>/dev/null)
  answered=$(printf '%s' "$codes" | grep -c .)
  missing=$(($# / 3 - answered))
  while [ "$missing" -gt 0 ]; do
    codes="$codes
000"
    missing=$((missing - 1))
  done
  printf '%s\n' "${codes#$'\n'}" >>"$results"
}

send_one_second() {
  local first=$1 slot=0 sent=0 upto
  local args
  # Ctrl+C stops new seconds from starting. Requests already on their way are left to finish.
  trap '' INT
  while [ "$slot" -lt "$slots" ]; do
    upto=$(((slot + 1) * rate / slots))
    args=()
    while [ "$sent" -lt "$upto" ]; do
      args+=(-o /dev/null "$base_url/api/departures?terminal=${TERMINALS[$(((first + sent) % ${#TERMINALS[@]}))]}")
      sent=$((sent + 1))
    done
    if [ "${#args[@]}" -gt 0 ]; then
      send_slot "${args[@]}" &
    fi
    slot=$((slot + 1))
    [ "$slot" -lt "$slots" ] && sleep "$pause"
  done
  wait
}

# Sets total, ok and failed from one copy of the results, so the three always add up
# while requests are still being answered.
count() {
  cp "$results" "$workdir/snapshot"
  total=$(wc -l <"$workdir/snapshot")
  total=$((total))
  ok=$(grep -c '^2' "$workdir/snapshot")
  ok=$((ok))
  failed=$((total - ok))
}

# ---- the run ----

stop=0
trap 'stop=$((stop + 1))' INT TERM HUP

if [ "$duration" -gt 0 ]; then
  say "$rate requests a second to $base_url for $duration seconds. Ctrl+C to stop early"
else
  say "$rate requests a second to $base_url. Ctrl+C to stop"
fi

started=$SECONDS
launched=0          # seconds of load started so far
next_progress=$PROGRESS_EVERY

while [ "$stop" -eq 0 ]; do
  if [ "$duration" -gt 0 ] && [ "$launched" -ge "$duration" ]; then
    break
  fi
  elapsed=$((SECONDS - started))
  if [ "$launched" -le "$elapsed" ]; then
    # After a long pause (a laptop that slept), carry on from now instead of sending the backlog at once.
    if [ $((elapsed - launched)) -gt 2 ] && [ "$duration" -eq 0 ]; then
      launched=$elapsed
    fi
    send_one_second $((launched * rate)) &
    launched=$((launched + 1))
    if [ "$launched" -ge "$next_progress" ]; then
      count
      say "${launched}s: $total answered so far, $failed failed"
      next_progress=$((next_progress + PROGRESS_EVERY))
    fi
  else
    sleep 0.1
  fi
done

# Let the requests already sent be answered. A second Ctrl+C gives up on them.
stops_before=$stop
wait
if [ "$stop" -ne "$stops_before" ]; then
  # shellcheck disable=SC2046  # one word per process ID is what kill wants
  kill $(jobs -p) 2>/dev/null
fi
trap '' INT TERM HUP

# ---- the result ----

count

echo
if [ "$failed" -gt 0 ]; then
  say "failed requests by answer (000 means no answer):"
  grep -v '^2' "$results" | sort | uniq -c | while read -r count code; do
    printf '  %s  x%s\n' "$code" "$count"
  done
fi

if [ "$total" -eq 0 ]; then
  echo "total:   0"
  echo "failed:  0"
  echo "success: none sent"
  exit 1
fi

# Rounded down to two decimal places, so 100.00% is only ever printed for no failures at all.
hundredths=$((ok * 10000 / total))
echo "total:   $total"
echo "failed:  $failed"
printf 'success: %d.%02d%%\n' $((hundredths / 100)) $((hundredths % 100))

[ "$failed" -eq 0 ]
