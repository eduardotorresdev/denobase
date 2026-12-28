# Changelog

## 0.10.1

- Deleting thousands of records in one transaction no longer reads every list relation once per record: after the first
  deletes, the ids the lists hold are read once.
- S3: text files (CSV, XML, ...) are no longer served empty behind a proxy that compresses them, as Cloudflare R2 does
  (also released as 0.9.3).

## 0.10.0

Run `migrate create` after updating (new indexes) and, in tests, `test-data` again (the schema fingerprint changed). New
features are in [docs/beyond-pocketbase.md](./docs/beyond-pocketbase.md).

### May change what your app does

- **Traces are sampled by default.** `traces.sampleRatio` went from 1 (every trace) to 0.1 (one in ten), and
  `minDurationMs` from 0 to 1; failed and slow traces are still kept.
- **Rate limits now apply.** `settings.rateLimits` was stored and ignored; one saved with `enabled: true` starts to
  count. Behind a proxy set `settings.trustedProxy` first, or everyone shares one IP.
- **Delete treats relations as PocketBase does.** Records pointing at the deleted one lose the reference; a required
  relation refuses the delete with 400; `cascadeDelete: true` deletes them too.
- A composite unique index, and two creates racing for one id, answer 400 `validation_not_unique` instead of 500.
- `fields` with an invalid modifier is 400. `PATCH /api/settings` refuses invalid rate limits.
- A list, count or aggregate that still reads after 30 s answers 400.
- A sign-in with an unknown e-mail takes as long as one with a wrong password. With 50 sign-ins waiting, the next
  is 429.
- A code sent to a phone does not verify the e-mail, and one sent to an old e-mail does not verify the new one.
- `serve` starts the queue's normal executor when there is a job and stops it after 90 s idle: what a job module keeps
  in memory does not outlive that. `DENOBASE_EXECUTOR_IDLE_MS=0` keeps it up.
- JSON answers of 1 KB or more are compressed (`Vary: Accept-Encoding`); `compress: false` turns it off.
- A realtime client too slow to keep up gets only the newest state of each record, and is disconnected when it stops
  reading. Reload the data on every `PB_CONNECT` after the first.
- `overrideDeps`, a seam for the engine's own tests, is no longer exported.

### Faster

- Passwords and uploads are handled before the write transaction, so they no longer hold the only writer.
- Under `serve`, passwords are checked on their own thread; an already checked token is not checked again.
- Reads over tables of more than 50,000 rows run on a read-only thread.
- Realtime rules that compare text with `equals`/`in` are decided in memory.
- Request logs are written in batches. Commands and heavy dependencies load on first use.

### Fixed

- `service.with(options).on(app)` called a service method named `on` instead of answering the service of that app.
- `store.tx(fn)` now exists, as the README said.
- A job that enqueued another in an in-memory db lent it its own lease.
