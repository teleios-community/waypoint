# The trip-event generator

`make events` changes the status of trips at a steady rate, the way a busy terminal does: boarding, delayed, moved to another bay, departed. Every change makes the API ask the notifications service for one message per booking on that trip. Every trip in the sample data has exactly two bookings, so:

> one event = two notifications

It only does anything useful when the API has `NOTIFICATIONS_URL` set. Without it the statuses still change, and no notification is requested.

## Using it

```bash
make events                              # 5 events a second, against the API on localhost:8080
make events RATE=20                      # 20 a second
make events RATE=5 DURATION=120          # stop by itself after 120 seconds
make events RATE=5 NAMESPACE=waypoint    # against a cluster
```

Stop it with Ctrl+C. It lets the requests in flight finish, then prints the count:

```text
events: 5 events a second across 200 trips, to http://localhost:8080. Ctrl+C to stop
events: 50 sent so far, 50 accepted, 0 failed
events: 100 sent so far, 100 accepted, 0 failed
^C
events: sent 117 events in 23 seconds: 117 accepted, 0 failed
events: each accepted event asks for one notification per booking: expect 234 messages
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `RATE` | `5` | Events per second. A whole number from 1 to 100 |
| `NAMESPACE` | empty | Empty: call the API on `localhost:8080`. Set: see below |
| `DURATION` | none | Seconds to run for. Without it, until Ctrl+C |
| `API_URL` | `http://localhost:8080` | Where the API is when `NAMESPACE` is empty, if it isn't on the usual port |

### Against a cluster

With `NAMESPACE` set, the tool opens its own `kubectl port-forward` to the Service `api` (port 8080) in that namespace, on a free local port, sends the events through it, and closes it when it exits. It uses whatever cluster your current `kubectl` context points at, and you need permission to port-forward to that Service.

A port-forward is tied to one pod. If that pod goes away during a run (a rollout, a scale-down), the tool opens a new port-forward and carries on; the few events sent in between are counted as failed.

The route it calls, `POST /internal/trips/<id>/status`, is not reachable through the Gateway or the front end, on purpose. That is why the tool goes through a port-forward and not through the public address.

## What counts as what

- **sent**: requests the tool made.
- **accepted**: the API answered `2xx`. The trip's status changed.
- **failed**: anything else, including no answer within 5 seconds. When there are failures the summary lists the answers; `000` means there was no answer at all.

"Accepted" is the API's word only. Whether the two notifications were queued and delivered is for the metrics to say: `notifications_enqueued_total` on `notifications`, and `GET /stats` on `mock-provider`. The API's call to `notifications` is best effort, so with `notifications` down the events are still accepted and nothing is queued.

## What it needs

Bash and `curl`, and `kubectl` when `NAMESPACE` is set. It works with the Bash 3.2 that macOS ships.

It picks its trips from `GET /internal/trips` on the API and asks again every minute. If it can't get the list when it starts, it says so and exits with an error: the API isn't running there, or hasn't reached its database yet.

## Limits

- The pace is steady to within a few percent over a run, not event by event: it sends, sleeps, and catches up once a second if it has fallen behind.
- Above about 100 events a second the cost of starting `curl` for every event gets in the way. `RATE` stops at 100.
- Statuses are picked at random, so a trip can be told it is boarding after it has departed. The API allows it, and the same status twice sends the notifications again.
