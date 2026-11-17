# mock-provider

A stand-in for the SMS provider. The [worker](../worker/README.md) sends it every notification; it accepts each one, keeps count, and sends nothing to anyone. No real message leaves the system and no paid account is needed. Run it alongside the product in every environment.

It can also be made to fail or to answer slowly, to see how the worker copes.

## What it does

| Route | Behaviour |
| --- | --- |
| `POST /messages` | Body `{"to", "message", "idempotency_key"}`. Records the message and answers `202` with `{"status":"accepted","duplicate":false}`. `400` for a bad body |
| `GET /stats` | The counters, as JSON |
| `GET /messages?limit=20` | The most recent messages it accepted, newest first. It keeps the last 100 |
| `POST /reset` | Sets the counters back to zero and forgets the messages. `204` |
| `GET /healthz` | `200` with `{"status":"ok"}` |

It listens on port 8082. Only the worker needs to reach it.

### The counters

```bash
curl -s localhost:8082/stats
```

```json
{"received_total":1005,"unique_total":1000,"duplicates_total":5,"failed_total":0}
```

| Field | Meaning |
| --- | --- |
| `received_total` | Every request it accepted, repeats included |
| `unique_total` | How many different `idempotency_key` values those requests carried. The worker uses the queue row's id as the key, so this is the number of different notifications that arrived |
| `duplicates_total` | `received_total` minus `unique_total` |
| `failed_total` | Requests refused on purpose because of `FAIL_RATE`. They are in neither of the totals above |

Delivery is at least once, so after a worker crash the same notification can arrive twice. When it does, `received_total` moves ahead of `unique_total`. **To check that nothing was lost, compare `unique_total` with the number of notifications enqueued.** `received_total` is only equal to it when nothing was ever sent twice.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8082` | Port to listen on |
| `FAIL_RATE` | `0` | A number from 0 to 1: that fraction of `POST /messages` requests is answered `503` and not recorded. `1` refuses everything |
| `LATENCY_MS` | `0` | Delay added to every `POST /messages` request, in milliseconds |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

`FAIL_RATE` and `LATENCY_MS` apply to `POST /messages` only. The health check and the counters always answer.

It has no metrics endpoint. The worker's metrics say what was sent; this says what arrived.

## Logs

One JSON object per line on stdout. Each accepted message logs `message accepted` with `to`, `idempotency_key` and `duplicate`, and each request logs `request` with `request_id`, `route`, `status` and `duration_ms`. Requests to `/healthz` and `/stats` are logged at `debug`.

## Running it

From this directory:

```bash
npm ci
npm run build
npm start
```

It writes nothing to disk. On `SIGTERM` it answers the requests in flight and exits with code 0.

### In a container

Its Dockerfile is not in this repository yet. It comes in the capstone add-on, a download for Project 13, with the commands to build and run the image. Nothing needs the mock provider in a container before then.

### Tests

```bash
npm run lint
npm test          # needs nothing but Node
```

## Known limitations

1. **Everything is in memory.** A restart sets the counters to zero and forgets the messages. Compare numbers within one run.
2. **One replica only.** Two replicas would each count their own share, and `GET /stats` would answer for whichever one the request reached.
3. **Memory grows with the number of different keys.** It remembers every `idempotency_key` it has seen so that it can count duplicates. That is a few megabytes for the hundreds of thousands of messages a test produces; it is not meant to run for months. `POST /reset` empties it.
4. **It accepts duplicates.** A real provider that honoured `idempotency_key` would drop the second copy. This one records both, which is the point: it lets you see them.
5. **No authentication.**
