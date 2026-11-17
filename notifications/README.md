# notifications

Takes "tell this passenger" requests from the Waypoint API and puts them on a queue. It sends nothing itself: the [worker](../worker/README.md) takes rows off the queue and sends them to the provider.

```text
api  --POST /notify-->  notifications  --INSERT-->  notification_queue (PostgreSQL)  <--claims--  worker  --POST /messages-->  provider
```

The queue is a table, `notification_queue`, in the same database as everything else. There is no message broker.

## What it does

| Route | Behaviour |
| --- | --- |
| `POST /notify` | Checks the body, writes one row to `notification_queue` with status `queued`, answers `202` with `{"id": <queue id>}`. `400` for a bad body, `413` for a body over 16 KiB, `503` when the row could not be written |
| `GET /healthz` | `200` with `{"status":"ok"}` whenever the process is up. Never touches the database |
| `GET /readyz` | `200` when a notification could be queued right now: the database answers and the queue table exists. `503` otherwise |
| `GET /metrics` | Prometheus text format |

It listens on port 8081 and is internal only: nothing but the API should be able to reach it. There is no authentication, so anything that can reach the port can queue a message to any number.

### The request

The API sends one request per booking on the trip whose status changed:

```json
{
  "trip_id": 1234,
  "booking_ref": "TRC-7F3K9Q",
  "to": "+2348012345678",
  "kind": "boarding",
  "message": "Your coach to Abuja is boarding at bay 4, Jibowu."
}
```

| Field | Rule |
| --- | --- |
| `trip_id` | A positive whole number |
| `booking_ref` | Text, up to 64 characters |
| `to` | Text, up to 64 characters. Not checked for being a real number |
| `kind` | `boarding`, `delayed`, `bay_changed` or `departed` |
| `message` | Text, up to 1,000 characters |

An `X-Request-Id` header is kept and logged, so one status change can be followed from the API's log into this one.

### The database

The service **never creates or changes a table**. The API owns the schema and creates `notification_queue` when it starts. If this service starts first, or the database is away:

- the process starts and stays up, and `/healthz` answers `200`;
- `POST /notify` answers `503` until the table can be written to, then works with no restart;
- the log says which it is: `waiting for the API to create notification_queue`, or `database not reachable, will keep trying`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | none | `postgres://user:secret@host:5432/database`. Add `?sslmode=require` for a server that insists on TLS |
| `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `PGSSLMODE` | none | Used when `DATABASE_URL` is unset. Easier than a URL when the secret has characters that would need escaping |
| `PORT` | `8081` | Port to listen on |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

`sslmode` means what it means to `psql`, and what it means in the API: `disable` (the default), `require` (encrypt, don't check the certificate), `verify-ca`, `verify-full`. `sslrootcert` in the URL, or `PGSSLROOTCERT`, names a CA certificate file for the two `verify` modes.

## Metrics

| Metric | Type | Meaning |
| --- | --- | --- |
| `notifications_enqueued_total` | counter | Rows this process has written to the queue |
| `notifications_queue_depth` | gauge | Rows in `notification_queue` that are not finished: status `queued` or `sending` |

Plus the usual `process_*` and `nodejs_*` metrics.

`notifications_queue_depth` is here, and not on the worker, on purpose: when there is no worker at all, something still has to say how long the queue is.

Two things to know before building a dashboard or an alert on them:

- **The counter is per process.** Each replica counts what it wrote, and the count starts again from zero when the process restarts. Add the replicas together, and use `rate()` or `increase()` instead of the raw number.
- **The gauge is the same on every replica.** It is read from the database when Prometheus scrapes (at most once a second), so two replicas report the same queue, not half each. Take the `max`, not the `sum`. If the database can't be read, the gauge keeps its last value instead of disappearing (zero if it has never been read), and the log says so once.

## Logs

One JSON object per line on stdout: `ts`, `level`, `msg`, and on request lines `request_id`, `method`, `route`, `status`, `duration_ms`. An accepted notification also logs `queue_id`: the same number appears as `queue_id` in the worker's log and as `idempotency_key` at the provider. Requests to `/healthz`, `/readyz` and `/metrics` are logged at `debug`.

## Running it

```bash
npm ci
npm run build
DATABASE_URL=postgres://… npm start
```

- Needs Node 26 and PostgreSQL 16 with the API's tables in it.
- Runs as any non-root user and writes no files at all.
- On `SIGTERM` it stops accepting connections, answers the requests in flight, and exits with code 0. Well inside ten seconds.

### Tests

```bash
npm run lint
DATABASE_URL=postgres://… npm test
```

`npm test` needs a PostgreSQL 16 to talk to. The tests create a schema of their own in that database, with the tables in it, and drop it afterwards, so they don't disturb anything else there. Without `DATABASE_URL` the tests that need a database are skipped and say so.

## Known limitations

Read these before promising anything to an operator.

1. **The API's call to this service is best effort.** When a trip's status changes, the API makes one attempt per booking, waits at most two seconds, and does not retry. The status change succeeds whatever happens. So if this service is down, slow, in the middle of being replaced, or can't reach the database (a `503`), that passenger is not told, and nothing will tell them later. The only traces are a `warn` line in the API's log and the API's counter `notifications_dispatch_failures_total`. A message is safe once this service has answered `202`, not before.
2. **Delivery is at least once.** Once a row is in the queue it will be sent, but after a worker crash it may be sent twice. See the worker's README.
3. **Nothing here removes duplicates either.** The same status set twice on a trip is two requests and two messages. The API retrying (it doesn't today) would do the same.
4. **The table only grows.** Sent and failed rows are never deleted. Nothing in the product cleans the table up.
5. **Failed rows drop out of sight.** A row the worker has given up on has status `failed`. It is no longer in `notifications_queue_depth`, and nothing retries it.
6. **No authentication, no rate limit, no check on the phone number.** Keep the port away from everything but the API.
7. **Every replica needs its own database connections** (up to five each). `notifications_queue_depth` costs one `count(*)` per scrape per replica; it uses the queue's partial index, so it stays cheap while the queue is short.
