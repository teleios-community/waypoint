# worker

Takes notifications off the queue and sends each one to the provider. It serves no traffic and has no port of its own, apart from one for metrics.

```text
notification_queue (PostgreSQL)  <--claims rows--  worker  --POST /messages-->  provider (PROVIDER_URL)
```

The rows are put there by the [notifications service](../notifications/README.md). In every environment today the provider is [`mock-provider`](../mock-provider/README.md): no real message is sent.

## What it does

### The life of a row

```text
            claim                    provider says yes
 queued ─────────────▶ sending ─────────────────────────▶ sent
   ▲                     │
   │   provider failed,  │   provider failed
   └──── wait, retry ────┤   and attempts used up
                         └───────────────────────────────▶ failed
```

1. **Claim.** The worker takes rows that are `queued` and due (`next_attempt_at` has passed), oldest first, marks them `sending`, notes the time in `claimed_at` and adds one to `attempts`. It claims with `SELECT … FOR UPDATE SKIP LOCKED`, so several workers can run against the same table and no two of them get the same row.
2. **Send.** `POST {PROVIDER_URL}/messages` with `{"to", "message", "idempotency_key"}`. The key is the row's id. Any `2xx` answer is a success.
3. **Finish.** Success: the row becomes `sent`, with `sent_at`. Failure (another status, no connection, no answer in time): the row goes back to `queued` with a later `next_attempt_at`, or becomes `failed` once it has had `MAX_ATTEMPTS`.

### Retries

After a failed send the row waits before it is tried again: about 2 seconds after the first attempt, then 4, 8 and 16 (doubling, capped at 60, each give or take 10%, plus up to a second until the worker next looks). With the default of five attempts a message is given up on roughly 30 seconds after its first try. The reason for the last failure is kept in `last_error`.

A row marked `failed` is finished. Nothing retries it.

### Crashes: the visibility timeout

If a worker dies between claiming a row and finishing it, the row is left `sending`. No one is sending it. After `VISIBILITY_TIMEOUT_SECONDS` (30 by default) any worker may claim it again, and it is sent.

That is what **at least once** means here: a message that is in the queue is never lost, but if the worker died after the provider had accepted the message and before the row was marked `sent`, the provider gets it twice. Both copies carry the same `idempotency_key`, which is how a provider can spot the second one. `mock-provider` counts them: `received_total` goes above `unique_total`.

The worker gives the provider at most 5 seconds to answer, always well inside the visibility timeout, so a slow provider doesn't cause a second worker to take over a send that is still going.

A claim that a crash cut short counts in `attempts`, but it never fails a row by itself: a row is marked `failed` only after a send was really tried and refused.

### The database

The worker **never creates or changes a table**: the API owns the schema. It starts whether or not the database is there, and whether or not the table exists yet, and keeps trying. The log says which it is waiting for.

### The heartbeat file

The worker has no HTTP endpoint to probe. Instead it writes the current time to **`/tmp/worker-alive`** every 10 seconds, for as long as its loop is running and the database is answering it. The file's modification time is the signal:

- fresh (written in the last 10 seconds or so): the worker is alive and can reach its queue;
- stale, or not there: the worker is stuck, or it has lost the database for more than 10 seconds, or it has not yet reached the database since it started.

The provider being down does not make the file stale. Restarting the worker wouldn't fix the provider, and the messages are retried anyway.

### Stopping

On `SIGTERM` (or Ctrl+C) the worker stops claiming, lets the sends in flight finish and records their results, then exits with code 0. That takes at most a few seconds. If a send still can't finish in time, its row is released back to `queued` for another worker to pick up at once. It always exits inside ten seconds.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | none | As for the API and `notifications`. `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` and `PGSSLMODE` are used when it is unset |
| `PROVIDER_URL` | none, **required** | Base address of the provider, for example `http://mock-provider:8082`. The worker exits with an error if it is missing |
| `WORKER_CONCURRENCY` | `5` | How many messages this process sends at the same time |
| `VISIBILITY_TIMEOUT_SECONDS` | `30` | How long a claimed row is left alone before another worker may take it |
| `MAX_ATTEMPTS` | `5` | Failed sends before a row is marked `failed` |
| `METRICS_PORT` | `9100` | Port for `/metrics` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

Throughput is roughly `WORKER_CONCURRENCY` × the number of workers ÷ the time the provider takes per message. Each process holds up to `WORKER_CONCURRENCY + 2` database connections.

## Metrics

`GET /metrics` on port 9100. Nothing else is served there.

| Metric | Type | Meaning |
| --- | --- | --- |
| `notifications_sent_total{result="ok"}` | counter | Rows this process marked `sent`: the provider accepted the message |
| `notifications_sent_total{result="failed"}` | counter | Rows this process marked `failed`: given up after the last attempt |
| `notification_delivery_seconds` | histogram | Seconds from a row being enqueued to it being sent. Buckets at 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, **60**, 120, 300 and 600 |
| `notifications_send_retries_total` | counter | Sends that failed and were put back for another attempt |

Plus the usual `process_*` and `nodejs_*` metrics. The queue's length is not here: `notifications_queue_depth` is on the notifications service, which is still running when no worker is.

Things to know before building on them:

- **Counters are per process and start again from zero on a restart.** Add the workers together and use `rate()` or `increase()`. What a worker counted and had not yet been scraped for when it was killed is gone.
- **The histogram only sees messages that were sent.** A message that failed, or is stuck in the queue, is in no bucket. "How many were delivered within 60 seconds" is `notification_delivery_seconds_bucket{le="60.0"}` (Prometheus 3 stores the bucket boundary as `60.0`, so `le="60"` matches nothing there; Prometheus 2 used `le="60"`); "out of how many" has to come from what was enqueued, not from the histogram's own count.
- **`result="failed"` counts messages, not attempts.** A send that fails and later succeeds shows up in `notifications_send_retries_total` and then in `result="ok"`.

## Logs

One JSON object per line on stdout: `ts`, `level`, `msg` and fields. Each message leaves one `notification sent` line (`queue_id`, `attempt`, `delivery_seconds`), or `send failed, will retry` lines and, in the end, `notification failed, giving up`. `queue_id` is the id that `notifications` logged when it accepted the request, and the `idempotency_key` the provider sees.

## Running it

```bash
npm ci
npm run build
DATABASE_URL=postgres://… PROVIDER_URL=http://localhost:8082 npm start
```

- Needs Node 26, PostgreSQL 16 with the API's tables in it, and a provider.
- Runs as any non-root user. The only file it writes is `/tmp/worker-alive`, so `/tmp` must be writable; nothing else needs to be.

### Tests

```bash
npm run lint
DATABASE_URL=postgres://… npm test
```

`npm test` needs a PostgreSQL 16. The tests create a schema of their own with the tables in it and drop it afterwards. They include the ones that matter most for this service: a worker killed with `SIGKILL` in the middle of sending, two workers on one queue, and the retry path. Without `DATABASE_URL` the tests that need a database are skipped and say so.

## Known limitations

1. **Duplicates.** At least once, as above. A message can be sent twice when a worker is killed mid-send, and also when the worker can't reach the database to record a send that succeeded. Nothing on our side removes the duplicate; a real provider would have to, using the `idempotency_key`.
2. **A crash delays the messages that were in flight** by the visibility timeout: 30 seconds by default, before any retry delay. That is half of a 60-second target gone.
3. **Failed means failed.** After `MAX_ATTEMPTS` the row stays `failed` for ever. There is no dead-letter queue, no alert, and no retry short of changing the row by hand. A message fails when all of its attempts fall inside a provider outage, and with the defaults the attempts span about 30 seconds: an outage longer than that fails messages.
4. **No ordering.** Messages are sent roughly oldest first, but with several sends at once and retries, a passenger can get "bay changed" before "boarding".
5. **Polling.** An idle worker looks for work once a second, so a message can wait up to a second before it is picked up, and every worker runs one small query a second for nothing when the queue is empty.
6. **The heartbeat says nothing about the provider**, and nothing about whether messages are actually going out. It says the loop is turning and the database answers.
7. **A message that was never queued can't be sent.** The API's call to `notifications` is best effort: see the first limitation in that service's README.
8. **Finished rows are never deleted**, here or anywhere else.
