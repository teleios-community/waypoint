#!/usr/bin/env bash
#
# events.sh: the trip-event generator.
#
# Changes the status of trips at a steady rate through the API's internal route,
# POST /internal/trips/<id>/status. Every change makes the API ask the
# notifications service for one message per booking on that trip, and every trip
# has two bookings: one event, two messages.
#
#   make events                              5 events a second against localhost:8080
#   make events RATE=20                      20 a second
#   make events RATE=5 NAMESPACE=waypoint    against a cluster (see below)
#   make events RATE=5 DURATION=120          stop by itself after 120 seconds
#
# Stop it with Ctrl+C. It finishes the requests in flight and prints how many
# events it sent.
#
# Variables:
#   RATE        events per second, a whole number from 1 to 100. Default 5.
#   NAMESPACE   empty (the default): call the API on localhost:8080.
#               set: open a "kubectl port-forward" to the Service "api" in that
#               namespace, send the events through it, and close it on exit.
#   DURATION    seconds to run for. Default: until Ctrl+C.
#   API_URL     where the API is when NAMESPACE is empty. Default http://localhost:8080.
#
# Needs bash and curl, and kubectl when NAMESPACE is set.

set -u

RATE=${RATE:-5}
NAMESPACE=${NAMESPACE:-}
DURATION=${DURATION:-0}
API_URL=${API_URL:-http://localhost:8080}

API_SERVICE=api
API_PORT=8080
TRIP_LIMIT=200          # how many trips to spread the events over
REFRESH_SECONDS=60      # how often to ask the API for the trip list again
REQUEST_TIMEOUT=5       # seconds before one request counts as failed

say() { printf 'events: %s\n' "$*"; }
die() { printf 'events: %s\n' "$*" >&2; exit 1; }

case $RATE in
  '' | *[!0-9]*) die "RATE must be a whole number from 1 to 100, got \"$RATE\"" ;;
esac
if [ "$RATE" -lt 1 ] || [ "$RATE" -gt 100 ]; then
  die "RATE must be a whole number from 1 to 100, got \"$RATE\""
fi
case $DURATION in
  '' | *[!0-9]*) die "DURATION must be a whole number of seconds, got \"$DURATION\"" ;;
esac

command -v curl >/dev/null 2>&1 || die "curl is not installed"
if [ -n "$NAMESPACE" ]; then
  command -v kubectl >/dev/null 2>&1 || die "NAMESPACE is set, so kubectl is needed, and it is not installed"
fi

workdir=$(mktemp -d "${TMPDIR:-/tmp}/waypoint-events.XXXXXX") || die "cannot create a temporary directory"
results="$workdir/results"          # one HTTP status code per line, one line per event
forward_log="$workdir/port-forward.log"
: >"$results"

base_url=${API_URL%/}
forward_pid=''
stopping=0
launched=0
started=$SECONDS
trips=()

stop_port_forward() {
  if [ -n "$forward_pid" ]; then
    kill "$forward_pid" 2>/dev/null
    wait "$forward_pid" 2>/dev/null
    forward_pid=''
  fi
}

# Opens the port-forward on a free local port and sets base_url to it.
start_port_forward() {
  local waited=0 port=''
  : >"$forward_log"
  kubectl --namespace "$NAMESPACE" port-forward "service/$API_SERVICE" ":$API_PORT" >"$forward_log" 2>&1 &
  forward_pid=$!
  # kubectl prints "Forwarding from 127.0.0.1:<port> -> 8080" once the tunnel is up.
  while [ "$waited" -lt 200 ]; do
    port=$(sed -n 's/^Forwarding from 127\.0\.0\.1:\([0-9][0-9]*\) .*/\1/p' "$forward_log" | head -n 1)
    [ -n "$port" ] && break
    if ! kill -0 "$forward_pid" 2>/dev/null; then
      break
    fi
    [ "$stopping" -eq 1 ] && break
    sleep 0.1
    waited=$((waited + 1))
  done
  if [ -z "$port" ]; then
    stop_port_forward
    return 1
  fi
  base_url="http://127.0.0.1:$port"
  return 0
}

# Fills the array "trips" with trip ids from GET /internal/trips. Leaves it alone on failure.
load_trips() {
  local body ids
  body=$(curl --silent --show-error --fail --max-time "$REQUEST_TIMEOUT" \
    "$base_url/internal/trips?limit=$TRIP_LIMIT" 2>"$workdir/trips.err") || return 1
  # The answer is a JSON array of {"id": 123, "terminal": "LOS-JIB", "status": "scheduled"}.
  # Only the ids are needed, and they are plain numbers, so grep can pick them out.
  ids=$(printf '%s' "$body" | grep -oE '"id"[[:space:]]*:[[:space:]]*"?[0-9]+' | grep -oE '[0-9]+$')
  [ -n "$ids" ] || return 1
  # shellcheck disable=SC2206  # the ids are numbers: splitting on whitespace is what is wanted
  trips=($ids)
  return 0
}

# Sends one event and records the HTTP status it got ("000" when there was no answer).
send_event() {
  local id=$1 body=$2 code
  code=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time "$REQUEST_TIMEOUT" \
    --request POST --header 'Content-Type: application/json' --data "$body" \
    "$base_url/internal/trips/$id/status" 2>/dev/null)
  printf '%s\n' "${code:-000}" >>"$results"
}

# Picks a status at random. Boarding, delays and bay changes are what passengers
# are told about most; a departure now and then keeps the board moving.
event_body=''
pick_event() {
  local roll=$((RANDOM % 100)) minutes
  if [ "$roll" -lt 35 ]; then
    event_body='{"status":"boarding"}'
  elif [ "$roll" -lt 65 ]; then
    minutes=$(((RANDOM % 9 + 1) * 5))
    event_body="{\"status\":\"delayed\",\"delay_minutes\":$minutes}"
  elif [ "$roll" -lt 90 ]; then
    event_body="{\"status\":\"bay_changed\",\"bay\":\"$((RANDOM % 12 + 1))\"}"
  else
    event_body='{"status":"departed"}'
  fi
}

count_results() {
  # Both counts from one read of the file: requests still in flight keep adding to it, and two
  # separate reads could count more accepted answers than answers.
  local counts
  counts=$(awk '{ n++ } /^2/ { a++ } END { printf "%d %d", n, a }' "$results")
  recorded=${counts% *}
  accepted=${counts#* }
  failed=$((recorded - accepted))
}

# shellcheck disable=SC2329  # called from finish
summary() {
  local elapsed=$((SECONDS - started)) waited=0
  # Give the requests still in flight time to finish: each one ends within REQUEST_TIMEOUT.
  count_results
  while [ "$recorded" -lt "$launched" ] && [ "$waited" -lt $(((REQUEST_TIMEOUT + 1) * 10)) ]; do
    sleep 0.1
    waited=$((waited + 1))
    count_results
  done
  failed=$((launched - accepted))
  echo
  say "sent $launched events in $elapsed seconds: $accepted accepted, $failed failed"
  if [ "$failed" -gt 0 ] && [ "$recorded" -gt 0 ]; then
    say "answers that were not 2xx (000 means no answer):"
    grep -v '^2' "$results" | sort | uniq -c | sed 's/^/events:   /'
  fi
  if [ "$accepted" -gt 0 ]; then
    say "each accepted event asks for one notification per booking: expect $((accepted * 2)) messages"
  fi
}

# Runs on every way out: prints the count, closes the port-forward, tidies up.
# shellcheck disable=SC2329  # called through the EXIT trap below
finish() {
  local status=$?
  trap - EXIT INT TERM
  stopping=1
  if [ "$launched" -gt 0 ]; then
    summary
    # Nothing got through at all: that is a failure, whatever stopped the run.
    [ "$accepted" -eq 0 ] && status=1
  fi
  stop_port_forward
  rm -rf "${workdir:?}"
  exit "$status"
}

trap finish EXIT
trap 'stopping=1' INT TERM

if [ -n "$NAMESPACE" ]; then
  say "opening a port-forward to service/$API_SERVICE in namespace $NAMESPACE"
  if ! start_port_forward; then
    [ "$stopping" -eq 1 ] && exit 0
    printf 'events: kubectl port-forward did not come up:\n' >&2
    sed 's/^/events:   /' "$forward_log" >&2
    exit 1
  fi
fi

if ! load_trips; then
  printf 'events: could not get a list of trips from %s/internal/trips\n' "$base_url" >&2
  [ -s "$workdir/trips.err" ] && sed 's/^/events:   /' "$workdir/trips.err" >&2
  printf 'events: is the API running there, and has it reached its database?\n' >&2
  exit 1
fi

if [ "$DURATION" -gt 0 ]; then
  say "$RATE events a second for $DURATION seconds, across ${#trips[@]} trips, to $base_url"
else
  say "$RATE events a second across ${#trips[@]} trips, to $base_url. Ctrl+C to stop"
fi

# The pause between two events, as a decimal number of seconds: 1 / RATE.
pause_ms=$((1000 / RATE))
pause=$(printf '%d.%03d' $((pause_ms / 1000)) $((pause_ms % 1000)))

last_refresh=$SECONDS
last_report=$SECONDS
last_second=-1

while [ "$stopping" -eq 0 ]; do
  elapsed=$((SECONDS - started))
  if [ "$DURATION" -gt 0 ] && [ "$launched" -ge $((DURATION * RATE)) ]; then
    break
  fi

  # Once a second: housekeeping.
  if [ "$elapsed" -ne "$last_second" ]; then
    last_second=$elapsed
    if [ -n "$NAMESPACE" ] && ! kill -0 "$forward_pid" 2>/dev/null; then
      # The pod behind the port-forward went away (a rollout, a scale-down). Open a new one.
      say "the port-forward ended, opening it again"
      forward_pid=''
      start_port_forward || say "the port-forward did not come up, trying again in a second"
    fi
    if [ $((SECONDS - last_refresh)) -ge "$REFRESH_SECONDS" ]; then
      last_refresh=$SECONDS
      load_trips || true
    fi
    if [ $((SECONDS - last_report)) -ge 10 ]; then
      last_report=$SECONDS
      count_results
      say "$launched sent so far, $accepted accepted, $failed failed"
    fi
  fi

  # Stay on schedule: by the end of this second, (elapsed + 1) x RATE events are due.
  if [ "$launched" -ge $(((elapsed + 1) * RATE)) ]; then
    sleep 0.02
    continue
  fi

  pick_event
  send_event "${trips[$((RANDOM % ${#trips[@]}))]}" "$event_body" &
  launched=$((launched + 1))

  # Behind schedule (starting curl and sleep takes time too): skip the pause and catch up.
  if [ "$launched" -ge $((elapsed * RATE)) ]; then
    sleep "$pause"
  fi
done

exit 0
