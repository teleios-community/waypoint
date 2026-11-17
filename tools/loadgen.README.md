# The load generator

`tools/loadgen.sh` sends a steady stream of `GET /api/departures?terminal=<code>` requests to Waypoint, taking the seven terminals in turn, and counts what comes back. Use it to see whether Waypoint keeps answering while you do something to it: delete a pod, drain a node, roll out a release, scale it.

It needs bash (3.2 or later, so the one on a Mac is fine) and curl. Nothing else.

## Using it

```bash
tools/loadgen.sh http://localhost:8080                                     # 10 a second until Ctrl+C
tools/loadgen.sh --duration 120 http://waypoint.localtest.me:8080          # two minutes, then stop
tools/loadgen.sh --rate high --duration 360 http://waypoint.localtest.me:8080
tools/loadgen.sh --rate 25 https://waypoint.example.com                    # 25 a second
```

```text
tools/loadgen.sh [--rate RATE] [--duration SECONDS] BASE_URL
```

| Argument | Meaning |
| --- | --- |
| `--rate RATE` | `default` (10 requests a second), `high` (800 a second), or a whole number of requests a second from 1 to 2000. Left out: `default` |
| `--duration SECONDS` | How long to send for. Left out: until you press Ctrl+C |
| `BASE_URL` | Where Waypoint answers, starting `http://` or `https://`, with no path: the API itself, the front end, or whatever is in front of both. The requests go to `BASE_URL/api/departures` |

`default` is a gentle, realistic trickle: one API replica barely notices it. `high` is enough to keep two API replicas with 100m of CPU each well above 60% of their CPU, so an autoscaler set to that target adds replicas. Above 20 a second the requests share connections (see below), which keeps the load on Waypoint rather than on your machine. At `high` the tool itself uses about a third of one CPU core.

## What it prints

A line every ten seconds while it runs, then the totals when it stops, at the end of `--duration` or when you press Ctrl+C:

```text
loadgen: 10 requests a second to http://waypoint.localtest.me:8080 for 120 seconds. Ctrl+C to stop early
loadgen: 10s: 90 answered so far, 0 failed
...
loadgen: 120s: 1189 answered so far, 0 failed

total:   1200
failed:  0
success: 100.00%
```

When something failed, the failures are listed by answer first. `000` means no answer at all: the connection was refused, dropped, or nothing came back within five seconds.

```text
loadgen: failed requests by answer (000 means no answer):
  503  x99
total:   1200
failed:  99
success: 91.75%
```

**A request has failed when the answer is not `2xx`, or when there is no answer within five seconds.** Redirects aren't followed, so a `301` counts as a failure: point it at the address that answers, not at one that redirects.

The success percentage is rounded down, so `100.00%` only ever means no failures at all.

| Exit status | Meaning |
| --- | --- |
| `0` | Every request succeeded |
| `1` | At least one failed, or none was sent |
| `2` | The command line was wrong. Nothing was sent |

## Stopping it

Ctrl+C stops it from starting anything new, waits for the requests already sent (at most five seconds), prints the totals and exits. Press Ctrl+C a second time to stop waiting.

## How the requests are sent

Each second's requests are spread evenly across the second, and each new batch starts on time whether or not the previous ones have been answered. A slow Waypoint gets the same load as a fast one, the way real passengers don't wait for each other.

- Up to 20 a second, every request is its own `curl` and its own connection.
- Above 20 a second, the second is cut into 20 slots. Each slot is one `curl` that sends its share of the requests one after another on one connection. If a connection breaks or times out part of the way through a slot, the rest of that slot isn't sent, and every request in it is counted as failed, including the ones that were never sent.
