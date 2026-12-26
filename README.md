# Tomato Live – Order Dispatch and Live Tracking Backend

Tomato Live is a backend project for food delivery dispatch and live order tracking.

The API takes an order from placement through signed payment, restaurant preparation, asynchronous rider dispatch, live delivery tracking and completion. Customers can ask questions grounded in their own order records. Refunds and public hosting are outside the implementation.

## Assessment guide

The city target is 50,000 orders a day. The time-critical step is matching a paid READY order with a nearby available rider while several workers and clients may be racing. Express and strict TypeScript handle HTTP, PostgreSQL and Prisma own business state, Redis GEO tracks fresh positions, and BullMQ runs dispatch and expiry. See [Architecture](ARCHITECTURE.md) for diagrams and [Walkthrough](docs/WALKTHROUGH.md) for a 20-minute demo.

| Area    | Implementation and evidence                                                                                             |
| ------- | ----------------------------------------------------------------------------------------------------------------------- |
| M1      | Argon2id, JWT, current identity, role and resource checks, Zod and consistent HTTP errors                               |
| M2      | Transactional state machine, history and customer-scoped idempotency                                                    |
| M3      | Redis GEO, five-second GPS cadence and exact 60-second freshness cutoff                                                 |
| M4      | Outbox, nearest eligible dispatch, 30-second reservations, acceptance and recovery                                      |
| M5      | Customer SSE across processes, fresh snapshots and geographic ETA                                                       |
| M6      | Raw-body HMAC verification, replay rejection and durable payment                                                        |
| M7      | Groq tool selection and authorized local facts. Live provider and local fallback verified through the support endpoint. |
| G1      | PostgreSQL, Redis, queue, competing HTTP requests, lock waits, rollback and recovery tests                              |
| G2      | Real HTTP simulator with isolated persisted-state checks                                                                |
| Bonuses | Shared rate limits enabled. Route compatibility and demand-based radius individually opt-in                             |

### HTTP entry points

Open `/docs` or download `/openapi.json`. `GET /` links to the API and probes. Use `GET /health` for process health and `GET /ready` for dependencies.

| Calls under `/api`                                                                               | Caller                                                 |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| POST `/auth/register`, POST `/auth/login`, GET `/auth/me`                                        | Public registration and login, then bearer identity    |
| POST `/eval/actors`                                                                              | Only when explicitly enabled for evaluation            |
| POST `/orders`, GET `/orders/:id`, POST `/orders/:id/status`                                     | Customer places, authorized parties read or transition |
| POST `/payments/webhook`                                                                         | Provider signature                                     |
| POST `/riders/:id/location`, GET `/riders/:id/offers`, POST `/riders/:id/offers/:offerId/accept` | Owning rider profile                                   |
| GET `/orders/:id/track`, POST `/support/ask`                                                     | Owning customer                                        |
| GET `/admin/delays?limit=50&offset=0`                                                            | Admin                                                  |

### PowerShell delivery demo

Run `npm.cmd run build` followed by `npm.cmd run test:smoke` with the dedicated migrated test services for an automated demo. For manual testing, use the evaluation response below as `$actors`, create and pay an order for its first customer, then mark it ACCEPTED and READY as the restaurant. Keep a nearby rider online by sending GPS every five seconds. Use a rider with a pending offer. Set `$orderId` to the order UUID.

```powershell
$base = 'http://localhost:3000/api'
$r = $actors.riders[0]
$customerToken = $actors.customers[0].token
$headers = @{ Authorization = "Bearer $($r.token)" }
$path = "$base/riders/$($r.id)/offers"
$offer = (Invoke-RestMethod -Uri $path -Headers $headers).offers | Where-Object order_id -eq $orderId | Select-Object -First 1
if ($offer) {
  Invoke-RestMethod -Method Post -Uri "$path/$($offer.offer_id)/accept" -Headers $headers
}
curl.exe -N -H "Authorization: Bearer $customerToken" "$base/orders/$orderId/track"
```

Acceptance needs no body. HTTP 200 returns `{"id":"<order>","order_id":"<order>","status":"READY","total":250,"offer_id":"<offer>","assignment_id":"<assignment>"}`. Repetition, expiry and lost races return 409 with no extra slot conversion. Invalid IDs return 400, invalid authentication 401, wrong role 403 and missing or inaccessible rider or offer 404. Only the assigned rider can proceed through PICKED_UP and DELIVERED.

The first SSE frame looks like this before assignment. Each subsequent `assignment`, `location`, `status` or `eta` event carries the same complete shape. An active location contains `lat`, `lng` and `last_seen_at`. Comments every 15 seconds keep the stream open. Reconnect with a bearer token for a fresh snapshot. The stream ends at delivery or cancellation. Browser clients need a streaming fetch that accepts authorization headers.

```text
event: snapshot
data: {"id":"<order>","status":"READY","total":250,"payment_status":"PAID","assigned":false,"rider_id":null,"location":null,"eta_minutes":null,"eta_kind":"unavailable","delay_reason":"AWAITING_RIDER","timestamp":"2026-01-01T12:00:00.000Z"}

```

GET order and tracking both expose `eta_minutes` and `eta_kind`. Haversine kilometres to pickup plus delivery are multiplied by 1.3 and divided by 24 km/h, converted to minutes, then increased by three minutes for pickup. After pickup only the direct remaining leg counts. Round up to at least one minute. Assignment starts at READY, so normal trips have no remaining prep time. Missing or stale positions, missing assignments and cancellations give null/unavailable. Delivery gives zero/delivered. These estimates exclude traffic, route restrictions and any extra batch stops.

### Grounded support and operations

```powershell
$body = @{ order_id = $orderId; question = 'Has my payment succeeded?' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "$base/support/ask" -Headers @{Authorization="Bearer $customerToken"} -ContentType 'application/json' -Body $body
```

Example response before assignment with no provider key:

```json
{
  "answer": "Payment status is PAID. Order status is READY. No rider has been assigned. Pickup has not occurred. Arrival estimate unavailable.",
  "order_id": "<order>",
  "status": "READY",
  "payment_status": "PAID",
  "assigned": false,
  "eta_minutes": null,
  "delay_reason": "AWAITING_RIDER",
  "source": "fallback",
  "tools": ["get_payment_status", "get_order_status", "get_order_eta"]
}
```

[Groq lists the default model for tool use](https://console.groq.com/docs/tool-use/overview). One bounded call receives only recognized English intent words. After verifying ownership the backend accepts up to five calls with empty arguments to `get_order_status`, `get_rider_location`, `get_order_eta`, `get_payment_status` and `get_delay_reason`. The response lists every executed tool, including status, ETA and any requested fact added by the backend. Backend templates render actual facts. Only validated provider selections yield `source: tool_call`. Missing credentials, timeouts, throttling, unsupported calls or malformed output use the local fallback. To check live integration, supply a private key, restart and inspect `source` and `tools` on the same request. Never paste credentials into Swagger examples.

Admin results include page-local `counts` and `orders`, newest first, up to 100 per page. Delay codes describe current observations and heuristic thresholds. Unpaid and unconfirmed orders show their pending stage. Preparation exceeding 15 minutes after acceptance is flagged. Unassigned READY orders await a rider, with RIDER_UNAVAILABLE after at least one minute without a live offer. Missing fresh GPS on an active assignment indicates RIDER_OFFLINE, while a failed location read yields UNKNOWN. Pickup over ten minutes after assignment and delivery with elapsed time since pickup plus ETA above 30 minutes are flagged. ON_TIME means no current delay signal, including completed delivery. Cancellation gives UNKNOWN. No cause such as weather or traffic is inferred.

To provision an admin, register a new dedicated password account through the normal flow below and privately verify its owner, email and returned UUID. With a privileged database session, bind the two values to this parameterized statement, verify exactly one returned row before committing, and audit the change. Use a fresh login to obtain the admin token. Never elevate an evaluation identity or accept a role from registration.

```sql
UPDATE users SET role = 'ADMIN', updated_at = CURRENT_TIMESTAMP
WHERE id = $1::uuid AND email = $2 AND role = 'CUSTOMER'
  AND is_active AND password_hash IS NOT NULL
RETURNING id, role;
```

## Getting started

Use Node.js 22.18.0 and npm 10.9.3 to match the development environment. For local services, start Docker Desktop with Linux containers and Docker Compose v2 or newer. From the repository root, install dependencies with `npm ci`.

Run `npm run db:generate` after installation and after editing the schema. The ESM TypeScript client is generated into `src/generated/prisma/` and ignored by Git. Generation and validation require no database credentials. The build also generates the client before compiling.

For a fresh checkout, copy `.env.example` to `.env` once. In PowerShell use `Copy-Item .env.example .env` only if the file is absent. Choose two different URL-safe local passwords and replace each placeholder in both its password field and the corresponding URL. Keep this ignored file private. The PostgreSQL image initializes passwords only when the volume is empty.

On a fresh template generate independent local keys. This command fills only empty JWT and webhook key lines and prints neither key.

```sh
node -e "const fs=require('node:fs'), s=fs.readFileSync('.env','utf8'); const updated=s.replace(/^(JWT_SECRET|PAYMENT_WEBHOOK_SECRET)=$/gm,(_,name)=>name+'='+require('node:crypto').randomBytes(32).toString('hex')); if(updated!==s)fs.writeFileSync('.env',updated)"
```

```sh
docker compose config --quiet
npm run infra:up
npm run infra:status
npm run db:validate
npm run db:deploy
npm run db:status
npm run dev
```

Open [health](http://localhost:3000/health) and [readiness](http://localhost:3000/ready). The development server watches source files and reads `.env` with Node's built-in loader. Stop the app with Ctrl+C. Use `npm run infra:down` to stop only the two development services and retain their named volumes.

## Local services

PostgreSQL is the intended store for durable orders and transactional assignments. Redis stores the latest rider locations and heartbeats. The app runs on the host. Compose project `tomato-live` binds every published port to `127.0.0.1`.

| Service         | Host port | Purpose                                           |
| --------------- | --------- | ------------------------------------------------- |
| `postgres`      | 5432      | PostgreSQL 16, development database `tomato_live` |
| `redis`         | 6379      | Redis 7.4, development                            |
| `postgres-test` | 5433      | PostgreSQL 16, test database `tomato_live_test`   |
| `redis-test`    | 6380      | Redis 7.4, tests only                             |

Each service has its own named volume and health check. Redis uses append-only persistence and `noeviction`. The test profile uses a separate Docker network. The two start commands wait up to 90 seconds for their services to become healthy. `npm run infra:status` shows both groups, including stopped containers.

### Environment

- `NODE_ENV` accepts `development` (default), `test` and `production`. `PORT` defaults to 3000 and accepts integers from 1 through 65535.
- Development and production require `DATABASE_URL` and `REDIS_URL`. Use `postgres://` or `postgresql://` with a database name. For Neon use `sslmode=require` or `sslmode=verify-full` for verified TLS. The optional `channel_binding=require` enables channel binding support. Redis accepts `redis://` or `rediss://` for TLS and an optional numeric database index.
- Compose reads `POSTGRES_PASSWORD` and `TEST_POSTGRES_PASSWORD` from the local file. These initialize separate local users. Neither Compose password is needed by the deployed app.
- Test mode requires `TEST_DATABASE_URL` and `TEST_REDIS_URL`. The production app does not need test settings.
- `ENABLE_EVAL_ENDPOINTS` accepts only lowercase `true` and `false`. It defaults to `false` when absent. **Set `ENABLE_EVAL_ENDPOINTS=true` explicitly on the competition deployment**, including when `NODE_ENV=production`. Use a separate deployment with synthetic data only. Anyone with access to this endpoint can create accounts and receive working credentials.
- HTTP startup requires `JWT_SECRET`, exactly 32 cryptographically random bytes encoded as 64 hexadecimal characters. Supply a separate key for each deployment. `JWT_EXPIRES_IN` defaults to `24h` and accepts a positive integer followed by `s`, `m`, `h` or `d` up to seven days. Tests use ephemeral keys. Prisma commands require no JWT settings.
- HTTP startup also requires a separate `PAYMENT_WEBHOOK_SECRET`. Supply the exact organizer-provided string separately on the competition deployment. Do not decode it or reuse the JWT key. Quote significant spaces in local environment files. `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` accepts 1–3600 whole seconds and defaults to 300. Prisma commands need neither setting.

Invalid configuration stops startup before opening sockets. When a configured dependency is offline, HTTP still starts. Prisma and readiness share one PostgreSQL pool. Connection acquisition allows three seconds, SQL statements have a ten-second server timeout and the readiness query keeps a one-second client timeout. The location and readiness Redis client starts connecting in the background, with a 1.5-second connection timeout, one-second command timeout and reconnect delays capped at two seconds. Offline commands fail immediately. Each readiness request checks both services again, allowing recovery without a restart.

On SIGINT or SIGTERM the server stops accepting requests, polling and taking jobs. It drains HTTP, location cleanup, relay publications and active worker jobs before closing shared connections. Duplicate signals do not repeat cleanup. A 30-second deadline bounds shutdown.

## Database workflow

| Command                  | Effect                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------- |
| `npm run db:validate`    | Validate the Prisma schema offline                                                 |
| `npm run db:generate`    | Generate the Prisma Client                                                         |
| `npm run db:migrate`     | Print a proposed SQL diff from local development to the schema without applying it |
| `npm run db:deploy`      | Apply pending migration files to development                                       |
| `npm run db:status`      | Check development migration history                                                |
| `npm run db:test:deploy` | Apply pending migration files to the dedicated test database                       |
| `npm run db:test:status` | Check test migration history                                                       |

Use the npm scripts so `prisma.config.ts` can select the intended local target. Development requires loopback port 5432 and database `tomato_live`. Test commands use the same isolation checks as the infrastructure tests. These local scripts reject production mode and remote migration targets. For release migrations use the separate [production runbook](#production-runbook).

For a schema change, start with an up-to-date development database. Create a new timestamped directory in `prisma/migrations/` and run `npm run db:migrate -- --output prisma/migrations/<new_directory>/migration.sql` with the actual directory name. Review the SQL, preserve custom checks and partial indexes, and apply the reviewed file separately to each local database. Never edit a migration already applied. Regenerate the client and run both suites.

The schema groups users and profiles, orders and line items, payment events, offers and assignments, status history, customer-scoped idempotency records, outbox events and support classifications. PostgreSQL checks workload, coordinates, amounts, quantities, expiry and retry state. Composite foreign keys enforce ownership. Partial indexes limit pending and accepted offers while preserving expired attempts.

## Development and testing

| Command                | Purpose                                             |
| ---------------------- | --------------------------------------------------- |
| `npm run dev`          | Start the TypeScript server and reload on changes   |
| `npm run typecheck`    | Check source and tests without emitting files       |
| `npm run lint`         | Check code with ESLint                              |
| `npm run lint:fix`     | Apply available ESLint fixes                        |
| `npm run format`       | Format files with Prettier                          |
| `npm run format:check` | Check formatting without writing files              |
| `npm test`             | Run ordinary tests once without external services   |
| `npm run test:watch`   | Rerun affected tests on changes                     |
| `npm run build`        | Compile application code and source maps to `dist/` |
| `npm start`            | Run the compiled server with Node.js                |

Supertest exercises the Express app directly. `npm test` and `npm run test:watch` require neither a running server nor Docker. Readiness tests use controlled probes.

Run real infrastructure tests separately, with the app stopped or running.

```sh
npm run infra:test:up
npm run db:test:deploy
npm run db:test:status
npm run test:infra
npm run build
npm run test:smoke
npm run bench:locations
npm run infra:test:down
```

`npm run test:infra` runs one test file at a time. This limits overlapping pool startup, fixture setup and teardown after earlier runs hit test deadlines. Each concurrency test still runs its HTTP requests and PostgreSQL transactions in parallel. The ordinary suite uses two file workers because parallel password hashing repeatedly exceeded the test deadline with the machine default. No timeout was increased. It needs no external services.

The suite explicitly selects test mode and reads local settings from the environment or `.env`. It only accepts loopback targets on ports 5433 and 6380, requires the test database name and rejects URL query options. It compares configured development targets after normalizing host aliases, ports and database names. Changing Redis credentials or database index does not isolate a Redis server. Schema tests roll back their own PostgreSQL transactions and check specific SQL errors. Redis tests remove only their own keys and randomly prefixed queues. Dispatch tests restrict claims to their own event IDs. Stopping tests preserves both test volumes.

The order smoke test starts the compiled app on a temporary loopback port, enables evaluation in that process and uses independent ephemeral signing keys. It checks health, readiness, Swagger, rider movement and ownership, placement, replay, conflict handling, privacy, the full delivery lifecycle and a separate cancellation. It verifies unpaid rejection, sends a signed payment by HTTP, rejects its replay and checks persisted state. It waits for the compiled relay to publish and the worker to reserve a real offer, then checks the rider API and cross-rider denial. The rider accepts through HTTP. The test checks a duplicate attempt, customer SSE, updated GPS, ETA, grounded support and final capacity. All status changes go through authenticated HTTP requests. The test removes only its own rows and closes its server and connections. Rebuild after source edits before running it again.

With the test services running and migrations applied, run `npx vitest run tests/infra/order-concurrency.test.ts` to repeat the PostgreSQL races, independent application and restart checks. `npm test` includes the fingerprint unit tests and OpenAPI checks.

For status updates, run `npx vitest run tests/infra/status-concurrency.test.ts` with the same test services. The suite starts competing transactions before any acquire order locks. Run `npm test` for all 36 state pairs and validation rules without Docker.

Run `npx vitest run tests/unit/payment.test.ts` without Docker for signature and clock checks. With dedicated services up, run `npx vitest run tests/infra/payment-concurrency.test.ts` to repeat the payment races, restart and recovery checks.

The earlier payment reliability check passed 254 ordinary tests and 353 infrastructure tests. Both standard infrastructure runs passed and left zero fixture rows or other test database connections. The 14 payment concurrency and recovery tests passed in three focused runs. Ten simultaneous copies of one signed event produced one HTTP 200, nine HTTP 409 responses and one stored payment. These checks cover local correctness. Production throughput remains unmeasured.

For production, follow the [production runbook](#production-runbook). The start script does not load the development `.env` file. To check the compiled server locally after building, run `node --env-file=.env dist/server.js`.

## Swagger UI and OpenAPI

With the server running, open [Swagger UI at /docs](http://localhost:3000/docs) or download the [OpenAPI 3.0.3 document](http://localhost:3000/openapi.json). Both use the current server. The evaluation operation appears only when enabled.

1. Expand a request, select **Try it out**, edit the JSON if needed and select **Execute**. For a token, use login or generate an evaluation actor below.
2. Select **Authorize**, paste the token alone into `bearerAuth`, select **Authorize** and close the dialog. Swagger adds the Bearer prefix. Authorization is cleared on reload.
3. Execute `GET /api/auth/me` to inspect that identity. For a direct HTTP request, set `Authorization: Bearer <token>`. Treat response bodies and generated curl commands as sensitive.

## Evaluation actors

To provision simulator accounts locally, set `ENABLE_EVAL_ENDPOINTS=true` in the ignored `.env` for an isolated database and restart with `npm run dev`. Send `POST /api/eval/actors` as `application/json` using Swagger or an HTTP client. No login, API key or custom header is required. With the flag disabled the route returns HTTP 404 `NOT_FOUND` without writing data.

```json
{
  "riders": 1,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 21.2514, "lng": 81.6296 },
  "rider_capacity": 2
}
```

The HTTP 200 response has `Cache-Control: no-store`. Placeholders below stand for UUIDs and signed tokens.

```json
{
  "riders": [
    { "id": "<rider profile UUID>", "token": "<rider JWT>", "capacity": 2 }
  ],
  "restaurants": [
    { "id": "<restaurant profile UUID>", "token": "<restaurant JWT>" }
  ],
  "customers": [{ "id": "<customer user UUID>", "token": "<customer JWT>" }]
}
```

All fields are required. To bound resource use, each count accepts integers from 0 to 1,000 and `rider_capacity` accepts integers from 1 to 100. The simulator example uses 100 riders, 5 restaurants and 200 customers with capacity 2. Each zero count produces an empty array. Three zeros skip database work. Coordinates must be finite numbers with latitude from −90 to 90 and longitude from −180 to 180. Numeric strings, extra fields and role overrides return HTTP 400 `VALIDATION_ERROR`. There is no ADMIN option.

Each call creates fresh active accounts with no password. Use their tokens immediately with `/api/auth/me`. JWT subjects always identify users. Customer IDs match `user.id`, rider IDs match `user.riderId` and restaurant IDs match `user.restaurantId`. Restaurant pickup points are within approximately 500 metres of `near`. Riders start with zero active orders and reserved offers. Use their profile IDs and tokens for the location endpoint below.

## Rider location pings

Use `riders[0].id` and the matching `riders[0].token` returned by `POST /api/eval/actors`. The path takes the rider profile UUID. The JWT subject identifies the user account. Send the current position every five seconds, even when stopped. Pings require no idempotency key.

```http
POST /api/riders/83a2a597-88c7-4d92-86db-a0840d23f449/location
Authorization: Bearer <rider token>
Content-Type: application/json

{"lat":21.2514,"lng":81.6296}
```

HTTP 200 echoes the submitted coordinates and returns the server heartbeat.

```json
{
  "rider_id": "83a2a597-88c7-4d92-86db-a0840d23f449",
  "lat": 21.2514,
  "lng": 81.6296,
  "last_seen_at": "2026-12-24T10:12:34.567Z"
}
```

- Send exactly two finite JSON numbers. Latitude must be within ±85.05112878 and longitude within ±180, inclusive. Invalid coordinates, extra fields and invalid path UUIDs return 400.
- Missing or invalid credentials and inactive accounts return 401. Other roles receive 403. Another rider's profile, a missing profile or an inactive profile returns 404.
- Redis GEO retains one latest position per profile in `tomato:{riders}:geo`. The accompanying `tomato:{riders}:last_seen` sorted set stores Redis time in milliseconds. Sending the same point refreshes the heartbeat. The last ping ingested wins, including delayed packets.
- Location service outages return 503. Send a current point when service resumes. The server performs a database-backed authentication lookup on each ping and writes location data only to Redis.

### Online status and nearby riders

A rider is online only with a valid position and a heartbeat aged **0 through 59,999 ms** according to Redis TIME. At exactly 60,000 ms the rider is offline, even if both sorted sets still contain the profile. A valid ping restores online status immediately, including a ping at the same coordinates. Redis failures stop selection.

Every ten seconds each server attempts one cleanup batch of up to 256 expired heartbeats. One Lua script finds the oldest expired scores, rechecks them and removes both index entries together. A ping processed first protects the fresh position. A ping processed later recreates both entries.

The internal `findNearestEligibleRiders` service accepts `center` (restaurant `lat` and `lng`), `radiusMetres`, `limit` and optional `excludedRiderIds`. It returns profile IDs, coordinates and distances nearest first, breaking ties by profile UUID. It requires an active rider profile and active RIDER account with `activeOrderCount + reservedOfferCount < capacity`. It uses batched Redis and PostgreSQL reads and expands the search when nearby riders cannot qualify.

Search covers up to 100 km and 10,000 geographic candidates. Selection is advisory. Dispatch rechecks eligibility and reserves capacity transactionally. The service creates no offers and exposes no public location listing.

With isolated services running, use `npx vitest run tests/unit/rider-presence.test.ts tests/infra/rider-availability.test.ts --maxWorkers=1` for the boundary, cleanup race and selection checks.

### Local location benchmark

With the dedicated test services running and migrations applied, run `npm run build` and `npm run bench:locations`. The compiled loopback app creates 100 evaluation riders and sends three rounds of authenticated pings with five seconds between scheduled round starts. Timing excludes actor creation, final position checks and cleanup. Reported request latency includes reading the JSON response. The benchmark checks correctness without setting a latency threshold.

In one local run, all 300 requests succeeded with zero failures in 10.94 seconds including the intervals. Mean request latency was 908.10 ms, median 852.66 ms, p95 1,363.63 ms and maximum 1,390.85 ms. Redis held 100 unique GEO members and 100 unique heartbeats. All 100 final positions matched within 0.000005 degrees per axis. These measurements describe synchronized local bursts. Production throughput remains unmeasured.

## Orders

### Place an order

Use a customer token and an active restaurant **profile UUID**. For local testing, generate one restaurant and two customers with the evaluation operation above. In Swagger, authorize as the first customer, open `POST /api/orders`, click **Try it out**, enter a fresh `Idempotency-Key` and replace the example `restaurant_id` with the generated restaurant ID. Select **Execute**.

```http
POST /api/orders
Authorization: Bearer <customer token>
Idempotency-Key: 601d7241-8505-4549-9a46-a169de494a8b
Content-Type: application/json

{
  "restaurant_id": "8c8e96d3-a4a1-4f44-b633-0d32261b69ab",
  "items": [
    { "name": "Paneer Butter Masala", "quantity": 2, "unit_price": 180 },
    { "name": "Butter Naan", "quantity": 3, "unit_price": 30 }
  ],
  "delivery_location": { "lat": 21.2514, "lng": 81.6296 },
  "delivery_address": "NIT Raipur, Chhattisgarh"
}
```

The API returns HTTP 201 and the persisted order.

```json
{
  "id": "0fd8a970-2c53-4225-960e-1d296c97fb30",
  "status": "PLACED",
  "payment_status": "PENDING",
  "total": 450,
  "restaurant_id": "8c8e96d3-a4a1-4f44-b633-0d32261b69ab",
  "items": [
    { "name": "Paneer Butter Masala", "quantity": 2, "unit_price": 180 },
    { "name": "Butter Naan", "quantity": 3, "unit_price": 30 }
  ],
  "delivery_location": { "lat": 21.2514, "lng": 81.6296 },
  "delivery_address": "NIT Raipur, Chhattisgarh",
  "created_at": "2026-12-23T12:00:00.000Z"
}
```

The competition brief specifies the endpoints, key header and core response fields. The snake_case body above and these limits are implementation choices. All request fields are required. Extra fields, including customer identity, totals, status and payment information, are rejected.

| Field                         | Accepted input                                                                                      |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `Idempotency-Key`             | One nonblank header of 1–128 printable ASCII characters, excluding commas. A new UUID works well.   |
| `restaurant_id`               | UUID of an active restaurant with an active restaurant account                                      |
| `items`                       | 1–100 entries                                                                                       |
| `name` and `delivery_address` | Nonblank strings without control characters. Trimmed limits of 150 and 500 characters respectively. |
| `quantity`                    | Integer 1–999                                                                                       |
| `unit_price`                  | JSON number from 0 to 9,999,999.99, up to two decimal places                                        |
| `delivery_location`           | Finite numeric latitude from −90 to 90 and longitude from −180 to 180, stored to six decimal places |

The server sums quantity × unit price using exact decimal arithmetic. Prices, totals and webhook amounts use rupees throughout. The maximum total is 9,999,999,999.99. The API sends JSON numbers, so ₹0.30 may appear as `0.3`. Zero-priced items and zero-total orders are valid and still start with payment pending. These assessment prices are synthetic inputs. A production service would resolve prices from a trusted catalogue.

### Retry an order safely

Generate one key per intended order and keep it until the outcome is known. If the connection drops, resend the same POST body above as the same customer with the original header, for example `Idempotency-Key: 601d7241-8505-4549-9a46-a169de494a8b`. A new key places a separate order even when the items are identical.

| Request                                         | Result                                                                                       |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| First committed placement                       | HTTP 201 with the order. The replay header is absent.                                        |
| Same customer, key and normalized contents      | HTTP 200 with `Idempotency-Replayed: true`, the original ID and the current persisted order. |
| Same customer and key, different valid contents | HTTP 409 `IDEMPOTENCY_CONFLICT`. The original order is unchanged.                            |
| Different customer using that key               | Independent placement under the authenticated customer.                                      |
| Retry after a rolled-back placement             | The key is still available. A valid request can return 201.                                  |

For example, retrying the sample with the same key after success returns the same ₹450 order. Changing the first quantity from 2 to 3 under that key returns the following error.

```json
{
  "error": {
    "code": "IDEMPOTENCY_CONFLICT",
    "message": "This idempotency key has already been used with a different request."
  }
}
```

Keys are case-sensitive after trimming surrounding HTTP whitespace. JSON property order, UUID case, equivalent numeric spellings and outer spaces on names and addresses do not change a new order's fingerprint. Item sequence matters. See [Architecture](ARCHITECTURE.md#order-idempotency) for compatibility with previously stored UUID spellings.

PostgreSQL permits only one committed order for a customer and key, even across simultaneous requests and separate app instances. A retry still requires valid customer authentication. It works after restaurant deactivation and reflects the latest order and payment status. It never adds items or history to the original order.

### Retrieve an order

Use the returned order ID in Swagger or send the following request.

```http
GET /api/orders/0fd8a970-2c53-4225-960e-1d296c97fb30
Authorization: Bearer <token>
```

HTTP 200 includes the placement fields and an ISO `updated_at` timestamp. The owning customer, active assigned rider and an administrator can see the complete order. The active owning restaurant receives the coordinates but no `delivery_address`. No role receives customer account details. An offer alone grants no access.

Invalid input, keys, monetary precision, totals or UUIDs return 400. Missing or invalid authentication returns 401. Non-customer placement returns 403. An unknown restaurant returns 404 and an unavailable restaurant returns 409. Retrieval returns the same 404 `ORDER_NOT_FOUND` for missing and inaccessible orders. To check privacy, repeat the GET using the second customer's token.

### Change an order's status

Use the order ID and a token belonging to the appropriate actor. The following example uses the owning restaurant's token after payment.

```http
POST /api/orders/0fd8a970-2c53-4225-960e-1d296c97fb30/status
Authorization: Bearer <restaurant token>
Content-Type: application/json

{ "status": "ACCEPTED" }
```

| Current status | Requested status | Who may act                                        | Effect                                                |
| -------------- | ---------------- | -------------------------------------------------- | ----------------------------------------------------- |
| PLACED         | ACCEPTED         | Owning active restaurant                           | Requires PAID, including zero-total orders            |
| PLACED         | CANCELLED        | Owning customer, owning active restaurant or admin | Preserves payment status                              |
| ACCEPTED       | READY            | Owning active restaurant                           | Records one pending ORDER_READY event                 |
| ACCEPTED       | CANCELLED        | Owning active restaurant or admin                  | Preserves acceptance time and payment status          |
| READY          | PICKED_UP        | Active assigned rider                              | Requires an accepted offer and open assignment        |
| PICKED_UP      | DELIVERED        | Active assigned rider                              | Completes the assignment and releases one active slot |

DELIVERED and CANCELLED are terminal. Customers can cancel only before acceptance. As a project policy, cancellation ends once the restaurant marks the order READY. Administrators can only cancel under the rules above. Cancellation never issues a refund. A cancellation may include an optional reason.

```json
{ "status": "CANCELLED", "reason": "Restaurant cannot fulfil the order" }
```

Status names are case-sensitive. A supplied reason must be nonblank, free of control characters and at most 500 characters after trimming. All other fields are rejected. The server sets timestamps and records the authenticated user's ID in history. The cancellation reason stays in storage.

HTTP 200 returns the order directly with `id`, `status`, `total`, `updated_at` and applicable ISO fields such as `accepted_at`, `ready_at`, `picked_up_at`, `delivered_at` or `cancelled_at`. The restaurant view omits the delivery address. GET and creation replay reflect committed changes. Repeating a status update returns 409. Use GET to check the result after an interrupted response.

Authentication failures return 401, malformed input returns 400 and disallowed role actions return 403. Missing or inaccessible orders return 404. Invalid transitions, unpaid acceptance and inconsistent rider workload return 409. Only the database payment status counts. New orders start PENDING, so use the automated smoke test to exercise delivery through a real assignment. READY commits the event that starts background dispatch.

## Asynchronous dispatch

Run `npm run dev` locally or `npm run build` followed by `npm start` with the production environment. Each server starts one relay and one BullMQ worker. Use the same PostgreSQL database, Redis database and queue prefix across replicas. Importing the Express app starts neither. No extra HTTP endpoint or separate worker command is needed.

The restaurant gets a response after PostgreSQL commits READY, history and the `ORDER_READY` event together. It need not wait for Redis or rider searches. The relay publishes the event and order UUIDs to the `dispatch` queue. **PROCESSED means publication was confirmed.** It says nothing about whether a rider has been assigned.

The worker selects nearby eligible riders using the restaurant as the origin. It rechecks the latest heartbeat and position before each reservation attempt. In PostgreSQL it locks the order first, then the candidate rider and associated account. It checks for an existing assignment or pending offer and reserves a slot only when `activeOrderCount + reservedOfferCount < capacity`. A single transaction increments the counter and inserts the offer. A partial unique index permits one PENDING offer per order and a database check guards total workload. The order stays READY.

```mermaid
sequenceDiagram
    participant HTTP as Order API
    participant DB as PostgreSQL
    participant Relay
    participant Queue as BullMQ
    participant Worker
    participant GEO as Redis GEO
    HTTP->>DB: Commit READY, history and event
    Relay->>DB: Claim due work and commit
    Relay->>Queue: Publish by event UUID
    Relay->>DB: Acknowledge publication
    Queue->>Worker: Dispatch
    Worker->>GEO: Search near restaurant and verify heartbeat
    Worker->>DB: Lock, recheck, reserve and insert PENDING
    Worker->>Queue: Delay expiry by offer UUID
    Queue->>Worker: Expire
    Worker->>DB: Lock, check clock, expire, release and enqueue redispatch
    Relay->>Queue: Publish new event for next rider
```

### List my rider offers

Call `GET /api/riders/:id/offers` with a rider Bearer JWT. Use the **rider profile UUID** returned by actor provisioning. No request body is required.

```sh
curl -H "Authorization: Bearer $RIDER_TOKEN" "http://localhost:3000/api/riders/$RIDER_ID/offers"
```

```json
{
  "offers": [
    {
      "offer_id": "0fd8a970-2c53-4225-960e-1d296c97fb30",
      "order_id": "14103a95-7082-4b37-8613-f4b15cb24dab"
    }
  ]
}
```

An empty list returns HTTP 200 with `{"offers":[]}`. Only PENDING offers with a future database deadline appear, ordered by expiration then offer UUID. Cached responses are disabled. Invalid UUIDs return 400, missing or invalid credentials or inactive users return 401, non-rider roles return 403 and inaccessible or inactive rider profiles return 404.

### Timeout and reassignment

Each offer lasts exactly 30 seconds from its PostgreSQL creation timestamp. The API hides it at the deadline even if a worker is late. A delayed job locks the order, original offer and rider, checks database time, marks the offer EXPIRED and releases one slot. The same transaction creates a fresh outbox event if the order still qualifies. The history remains available.

The worker tries up to ten candidates per delivery, nearest first among those who have yet to receive an offer. Once all available alternatives have been tried, it rotates to the least recently offered rider. A sole eligible rider can receive another offer after expiry. History and geographic search are each bounded at 10,000 records. Without a candidate the worker checks again after 2, 4, 8, 16 and then 30 seconds per attempt. New location pings make riders eligible on a subsequent search.

An accepted offer permanently records the assignment. An unanswered READY order can keep rotating and accumulating history. The deadline is precise, while actual release and replacement depend on worker availability and polling latency.

### Optional dispatch settings

| Variable                 | Default  | Allowed values                                       |
| ------------------------ | -------- | ---------------------------------------------------- |
| `DISPATCH_PREFIX`        | `tomato` | 1–80 letters (ASCII), digits, underscores or hyphens |
| `DISPATCH_CONCURRENCY`   | 4        | 1–16 active jobs per process                         |
| `DISPATCH_BATCH`         | 10       | 1–50 events per poll                                 |
| `DISPATCH_POLL_MS`       | 1000     | 100–60000 ms between batches                         |
| `DISPATCH_LEASE_MS`      | 30000    | 5000–300000 ms                                       |
| `DISPATCH_ATTEMPTS`      | 4        | 1–10 attempts including the first                    |
| `DISPATCH_BACKOFF_MS`    | 1000     | 100–60000 ms initial worker retry delay              |
| `DISPATCH_RADIUS_METRES` | 5000     | 1–100000 metres from the restaurant                  |

### Recover dispatch work

Publication is at least once. During an outage, pending events wait for Redis or retry with exponential backoff capped at five minutes. A crashed relay leaves a lease that another poll can reclaim. Repeated publication uses the same job ID. The worker rechecks PostgreSQL even for duplicates. Failed processing attempts back off exponentially. BullMQ can recover stalled jobs after a worker crash. Retention is limited to 500 completed and 1,000 failed jobs.

Every two seconds, each runtime checks a bounded page of expired offers and a page of READY orders. The expiry sweep works even when Redis is unavailable. The READY sweep restores missing jobs, retries retained terminal jobs with a 30-second cooldown and repairs missing intent. Each sweep advances through the page range before wrapping. A failed timer or a crash between commit and scheduling cannot permanently strand the reservation while recovery is running.

For manual investigation after Redis loss or exhausted worker retries, check the latest **published** event per eligible order. This query can also return healthy delayed jobs. Advance by event ID for larger results.

```sql
SELECT e.id AS event_id, o.id AS order_id
FROM dispatch_outbox e JOIN orders o ON o.id = e.order_id
WHERE e.event_type = 'ORDER_READY' AND e.status = 'PROCESSED'
  AND e.id = (SELECT id FROM dispatch_outbox WHERE order_id=o.id AND event_type='ORDER_READY' ORDER BY created_at DESC, id DESC LIMIT 1)
  AND o.status = 'READY' AND o.payment_status = 'PAID'
  AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.order_id = o.id)
  AND NOT EXISTS (SELECT 1 FROM rider_offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
ORDER BY e.id LIMIT 100;
```

After building, run `npm run dispatch:recover -- <event-uuid>` with the same settings as the server. Replace the placeholder with one event ID. The command reads the environment and loads missing settings from a local `.env` if present. It checks eligibility again, republishes a missing job under its original ID or retries a retained failed or completed job with a fresh attempt budget. It leaves active, waiting and delayed jobs alone. Concurrent recovery can race a state change. Recheck after an error. Leave PENDING and expired PROCESSING records to the relay.

Run `npx vitest run tests/unit/dispatch.test.ts tests/infra/dispatch.test.ts tests/infra/offers.test.ts --maxWorkers=1` against the test services for the focused checks. See [Dispatch delivery and recovery](ARCHITECTURE.md#dispatch-delivery-and-recovery) for the failure windows. The real delayed-job test waits for a full 30-second deadline.

### Local dispatch timing

One isolated PostgreSQL, Redis and BullMQ run measured 1,096 ms from the READY transaction returning to observing the first offer with the default one-second poll. The test checked for visibility every 10 ms. Eight concurrent calls to the processor for one order finished in 626 ms with one reservation. Four different orders competing for the same rider took 233 ms at capacity one and 140 ms at capacity two, creating exactly one and two reservations respectively.

In a separate real 30-second delayed-job test with two workers, duplicate dispatch and a 100 ms relay poll, the second rider's offer was created 340 ms after the first deadline by PostgreSQL timestamps. These are individual local observations. They do not estimate production throughput or percentiles.

## Mock payments

The competition mock provider sends `POST /api/payments/webhook` without a Bearer token. Send one `X-Signature: t=<unix seconds>,v1=<64 hex digits>` header and an uncompressed UTF-8 `application/json` body of at most 65,536 bytes. The optional charset is UTF-8. A synthetic event for a ₹450 order looks like this.

```json
{
  "id": "evt_payment_001",
  "type": "payment.succeeded",
  "data": {
    "order_id": "0fd8a970-2c53-4225-960e-1d296c97fb30",
    "amount": 450
  }
}
```

Only these fields and this event type are accepted. Use an opaque unique provider ID of up to 255 UTF-16 code units. Control characters, unpaired surrogates and blank IDs are invalid. Case and surrounding spaces are significant. Supply a valid order UUID and a nonnegative JSON number in rupees with at most two decimal places. The amount must exactly match the stored total, including zero, up to ₹9,999,999,999.99. Numeric strings, hidden precision loss and rounding are rejected.

### Sign a local request

Configure the local mock provider and server with the same private `PAYMENT_WEBHOOK_SECRET`. The signature is the hex HMAC-SHA256 of the ASCII timestamp digits, one period and the exact body bytes, using the secret string as UTF-8. Serialize once. Changing whitespace, property order or a trailing newline requires signing again. Swagger UI documents the request and leaves signing to the sender.

For a local exercise save this example as `send-payment.mjs` outside version control. Run `node --env-file=.env send-payment.mjs <order-uuid> <event-id>` from the project root with the UUID of a fresh ₹450 order. Choose a unique event ID, then reuse it for retries of that payment.

```js
import { createHmac } from 'node:crypto';

const secret = process.env.PAYMENT_WEBHOOK_SECRET;
const [, , order_id, id] = process.argv;
if (!secret || !order_id || !id)
  throw new Error('Supply a local secret, order ID and event ID');
const event = {
  id,
  type: 'payment.succeeded',
  data: { order_id, amount: 450 },
};
const body = Buffer.from(JSON.stringify(event) + '\n', 'utf8');
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', secret)
  .update(t + '.')
  .update(body)
  .digest('hex');
const response = await fetch('http://127.0.0.1:3000/api/payments/webhook', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Signature': `t=${t},v1=${v1}`,
  },
  body,
});
console.log(response.status, await response.json());
```

### Results and retries

The project returns HTTP 200 with `{"received":true,"order_id":"<order UUID>","payment_status":"PAID"}` after commit. The order stays PLACED. The owning restaurant can now send `{"status":"ACCEPTED"}` to `POST /api/orders/:id/status` with its Bearer token. Unpaid acceptance returns 409 even at ₹0. Only READY queues dispatch.

| HTTP      | Result                                                                                                                                                                                         |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400       | `INVALID_JSON` for malformed UTF-8 or JSON, `VALIDATION_ERROR` for an invalid event                                                                                                            |
| 401       | `INVALID_WEBHOOK_SIGNATURE` for invalid authentication or time. Both boundaries are inclusive, so the default accepts a difference of exactly 300 seconds in either direction and rejects 301. |
| 404       | `ORDER_NOT_FOUND`                                                                                                                                                                              |
| 409       | `PAYMENT_EVENT_ALREADY_PROCESSED`, `ORDER_ALREADY_PAID`, `PAYMENT_AMOUNT_MISMATCH` or `PAYMENT_NOT_ALLOWED`                                                                                    |
| 413 / 415 | `PAYLOAD_TOO_LARGE` or `UNSUPPORTED_MEDIA_TYPE`                                                                                                                                                |
| 500       | `INTERNAL_ERROR`                                                                                                                                                                               |

A fresh timestamp cannot reuse a committed event ID, even for another order or amount. The project deliberately rejects replays with 409. This protection survives app and pool restarts. Simultaneous payments for one order commit once, even across separate application instances. If a transaction rolls back before commit, its event ID remains available for retry. Check the current order after a lost response. Cancellation that commits first prevents payment. A later permitted cancellation preserves PAID and the payment record. No refund or external provider call occurs.

## Authentication

Send POST bodies as `application/json`. Replace the example placeholders locally. Keep passwords, signing keys and bearer tokens out of logs and source control.

### Register a customer

`POST /api/auth/register` accepts only the following three fields. Names are trimmed and limited to 100 characters. Emails are trimmed, lowercased and limited to 254 characters. Passwords must contain 8–128 Unicode code points with at least one non-whitespace character. Spaces are preserved.

```json
{
  "name": "Example Customer",
  "email": "customer@example.com",
  "password": "<your chosen password>"
}
```

Registration returns HTTP 201 with the public user. The server always assigns `CUSTOMER`. Submitting a role, profile ID, password hash, activity flag or any other extra field returns HTTP 400.

```json
{
  "user": {
    "id": "<user UUID>",
    "name": "Example Customer",
    "email": "customer@example.com",
    "role": "CUSTOMER"
  }
}
```

### Log in

`POST /api/auth/login` accepts only email and password.

```json
{
  "email": "customer@example.com",
  "password": "<your chosen password>"
}
```

HTTP 200 includes a signed access token and the public user.

```json
{
  "token": "<access token>",
  "user": {
    "id": "<user UUID>",
    "name": "Example Customer",
    "email": "customer@example.com",
    "role": "CUSTOMER"
  }
}
```

### Retrieve the current identity

```http
GET /api/auth/me
Authorization: Bearer <access token>
```

HTTP 200 has the same `user` envelope as registration. It reflects current database values. A rider or restaurant may also have a separate profile ID.

| Role         | Identity                                                                              |
| ------------ | ------------------------------------------------------------------------------------- |
| `CUSTOMER`   | Registered customer. The user UUID identifies the customer.                           |
| `RIDER`      | Provisioned rider. The response includes `riderId` when linked.                       |
| `RESTAURANT` | Provisioned restaurant operator. The response includes `restaurantId` when linked.    |
| `ADMIN`      | Provisioned administrator. Access must be explicitly granted on each protected route. |

Active accounts of all four roles can log in with valid password credentials. Evaluation accounts have a null password hash and cannot use password login. Public registration always creates a customer.

### Authentication errors

```json
{
  "error": {
    "code": "INVALID_CREDENTIALS",
    "message": "Invalid email or password."
  }
}
```

| HTTP | Code                   | Meaning                                                              |
| ---- | ---------------------- | -------------------------------------------------------------------- |
| 400  | `VALIDATION_ERROR`     | Missing, invalid or unexpected input                                 |
| 401  | `INVALID_CREDENTIALS`  | Login failed, including inactive and non-login accounts              |
| 401  | `UNAUTHORIZED`         | Missing or invalid token, inactive or deleted user, or outdated role |
| 403  | `FORBIDDEN`            | The authenticated role is outside the route's allowlist              |
| 409  | `EMAIL_ALREADY_EXISTS` | The normalized email is already registered                           |
| 500  | `INTERNAL_ERROR`       | Unexpected application or database error                             |

## Health and readiness

`GET /health` returns HTTP 200 with content type `application/json` when the app is responding.

```json
{
  "status": "ok",
  "service": "tomato-live-backend"
}
```

Liveness never calls either dependency. `GET /ready` runs PostgreSQL `SELECT 1` and Redis `PING` concurrently with a 2.5-second deadline per probe. It returns HTTP 200 when both succeed.

```json
{ "status": "ready", "services": { "postgres": "up", "redis": "up" } }
```

If a probe fails or times out, the response is HTTP 503 with `status` set to `not_ready` and each failed service marked `down`. No connection details are returned.

Unknown routes return HTTP 404 with code `NOT_FOUND`. Malformed JSON returns HTTP 400 with code `INVALID_JSON`. Both responses use the same error structure.

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "Route not found"
  }
}
```

## Production runbook

Deploy one always-on Docker web service with a managed PostgreSQL database and a dedicated persistent Redis service in the same region. Use authenticated TLS connections, a trusted certificate chain and Redis with noeviction, scripting, GEO, Pub/Sub, blocking commands and delayed jobs. Configure backups and test restores. Sleeping instances interrupt dispatch, expiry, reconciliation and SSE. [render.yaml](render.yaml) describes a paid Starter service with manual deploys. Review cost and set secrets privately before provisioning anything.

Production environment checklist (also see [.env.example](.env.example)):

- Set `NODE_ENV=production` and accept platform `PORT` (default 3000). Keep `ENABLE_EVAL_ENDPOINTS=false` except during isolated synthetic evaluation. Anyone reaching that enabled route can mint identities.
- Supply `DATABASE_URL` for a named PostgreSQL database with `sslmode=verify-full` and `REDIS_URL` using `rediss://` with credentials. Percent-encode special characters. Use a direct database endpoint with migration privileges for deployment and a restricted runtime identity when possible. Compose password fields and `TEST_*` variables are local only.
- Generate a private `JWT_SECRET` from 32 random bytes encoded in hex. Set a separate `PAYMENT_WEBHOOK_SECRET` shared with the payment sender. Defaults are `JWT_EXPIRES_IN=24h` and `PAYMENT_WEBHOOK_TOLERANCE_SECONDS=300`.
- Provide `GROQ_API_KEY` for live tool selection. Defaults are `GROQ_MODEL=openai/gpt-oss-20b` and `GROQ_TIMEOUT_MS=4000`.
- Estimates default to `ETA_SPEED_KMH=24`, `ETA_ROAD_FACTOR=1.3`, `ETA_PICKUP_MINUTES=3` and `ETA_PREP_MINUTES=15`.
- Optional dispatch defaults are `DISPATCH_PREFIX=tomato`, `DISPATCH_CONCURRENCY=4`, `DISPATCH_BATCH=10`, `DISPATCH_POLL_MS=1000`, `DISPATCH_LEASE_MS=30000`, `DISPATCH_ATTEMPTS=4`, `DISPATCH_BACKOFF_MS=1000`, `DISPATCH_RADIUS_METRES=5000`, `DISPATCH_BATCHING=false` and `DISPATCH_SURGE=false`. Match settings on replicas and isolate environments.
- `AUTH_LIMIT_PER_MINUTE=20` is shared by login and registration per IP. `SUPPORT_LIMIT_PER_MINUTE=30` applies per customer. Redis fixed windows return 429 and Retry-After seconds. They fail open during Redis outages. Keep `TRUST_PROXY_HOPS=0` unless all ingress follows a known fixed chain with sanitized forwarded headers and direct access blocked. Set it to that verified hop count. Configure an edge limit as additional protection.

Build on a Docker host and provide a protected environment file outside the repository for the following PowerShell example. Use managed service addresses reachable from the container. Review the pending migrations and take a backup before running the deploy command once per release.

```powershell
$settings = Join-Path $HOME 'tomato.production.env'
docker build -t tomato-live:assessment .
docker run --rm --env-file $settings tomato-live:assessment npm run db:production:deploy
if ($LASTEXITCODE -ne 0) { throw 'Migration failed' }
docker run -d --name tomato-live-api --restart unless-stopped --env-file $settings -e PORT=3000 -p 127.0.0.1:3000:3000 tomato-live:assessment
curl.exe --fail http://localhost:3000/ready
```

On Render select the Docker blueprint, configure the secret fields and the settings above, and use its pre-deploy command `npm run db:production:deploy`. Use the image CMD, `/ready` and the supplied port. For a Node host with production variables injected, run `npm ci --include=dev`, `npm run build`, `npm run db:production:deploy` and `npm start` in order. The API binds to 0.0.0.0 and starts the relay, workers, reconciliation and cleanup. No startup resets. Allow over 30 seconds for SIGTERM to drain. Verify `/`, `/ready`, `/docs/` and an authenticated stream through the actual public proxy before submission.

If readiness fails check TLS, DNS, ACLs, pool limits and migration state. If dispatch stalls inspect queue failures, READY/payment state, current rider pings and free capacity before running the recovery procedure below. Disable buffering, caching and compression for tracking, forward Authorization, and keep proxy idle timeouts above 15 seconds. For 409 on acceptance fetch a fresh offer list. For 429 obey Retry-After. For repeated fallback inspect model access, quota and timeout without logging keys.

## Simulator and performance

Use the dedicated empty test database and test Redis. Run alone. The local runner starts a compiled ephemeral API with temporary signing keys and a unique queue namespace. It checks committed assignments, counters, offers and orders before removing its own data. The normal run uses 100 moving riders, five restaurants, 200 customers and 200 orders. The load preset sends 300 orders over 120 seconds at capacity two. Each trip is accelerated to recycle slots.

```powershell
npm.cmd run infra:test:up
npm.cmd run db:test:deploy
npm.cmd run build
npm.cmd run simulate
npm.cmd run simulate:load
# Equivalent explicit load settings
npm.cmd run simulate -- --riders 100 --orders 300 --duration 120 --restaurants 5 --customers 200 --ping 5 --poll 7 --concurrency 16 --drain 90 --lat 21.2514 --lng 81.6296
npm.cmd run infra:test:down
```

Only against an explicitly authorized isolated environment, append `--base-url https://your-test-host.example --allow-remote` to the explicit command. Enable evaluation there and supply the matching signing secret privately. External mode has no database audit or cleanup. Disable the actor endpoint after evaluation. Never point this at real customer data.

The 90-second drain starts after submission workflows settle. The timer begins after initial actor creation and GPS warmup and includes drain. HTTP latency starts when a request gets a concurrency slot. Database first-offer latency runs from READY to reservation. Offer-to-accept time includes polling. Queue peaks are periodic samples. HTTP failures, missed deliveries and failed invariants produce nonzero exits. GPS positions move near the city center. These runs test dispatch and correctness with synthetic travel times, without modeling actual road speeds or guaranteeing production capacity.

### Local measurements

Final local run with the load preset and optional dispatch policies off. The last order request left at 119.605 seconds and all 300 reached READY by 120.192 seconds. All 300 were paid, offered, accepted and delivered. The run finished in 126.130 seconds, or 2.38 deliveries/s. The harness counted 6,524 requests including actor setup and initial GPS, with zero errors. Its reported 51.72 requests/s divides this count by the timed window, so it includes warmup requests in the numerator.

| Milliseconds                       |  P50 |  P95 |  P99 |
| ---------------------------------- | ---: | ---: | ---: |
| API                                |  157 |  685 | 1060 |
| Location POST                      |  125 |  341 |  557 |
| Acceptance POST                    |  402 |  964 | 1258 |
| READY to first offer, database     | 1410 | 2630 | 3160 |
| Offer to acceptance, database      | 3320 | 7155 | 8124 |
| READY response to poll observation | 4386 | 8211 | 9257 |

PostgreSQL held 300 orders, 300 offers and 300 assignments. No duplicate assignments, sampled capacity violations, active or reserved slot leaks, pending offers or stuck orders. Peak waiting plus active was nine. Final waiting, active and failed were zero. There were 70 delayed jobs, consistent with outstanding expiry timers that recheck offer state before releasing anything.

Two earlier load runs delivered 300 each but exited with errors. At two-second polling, eight accepts returned 409 out of 6,987 requests, first-offer P95 was 51,945 ms and peak backlog was 181. After tuning with five-second polling, one accept returned 409 out of 6,482 requests, P95 was 5,774 ms and peak backlog was 27. Changes included a single identity query, fewer reservation and recovery reads, staggering pings, prioritizing submissions and accepts, and finally polling every seven seconds independently of trip completion. Multiple variables changed, so individual effects are unproven.

## Project structure

```text
src/
  app.ts                     Express setup and route registration
  server.ts                  HTTP listener and connection lifecycle
  recover-dispatch.ts        Operator replay for one published event
  readiness.ts               Concurrent probes and deadlines
  config/
    env.ts                   Zod validation and test isolation
    database.ts              PostgreSQL connection pool
    prisma.ts                Prisma Client using the shared pool
    redis.ts                 Redis connection and recovery
  middleware/
    authenticate.ts          Bearer token and current account validation
    requireRole.ts           Explicit role allowlists
    errorHandler.ts          JSON error responses
    notFound.ts              Unmatched routes
  modules/auth/              Routes, controllers, validation and persistence
  modules/dispatch/          Relay, workers, reservation, expiry and reconciliation
  modules/evaluation/        Simulator account generation and nearby pickup points
  modules/orders/            Placement, money, access checks and serialization
  modules/payments/          Raw webhook, signature checks and payment transaction
  modules/riders/            Location pings, online checks, cleanup and nearest eligible riders
  docs/                      OpenAPI paths, schemas and example payloads
  types/express.d.ts         Typed request identity
  utils/                     Password, JWT and public error utilities
tests/
  unit/                      Password, JWT, coordinate and input checks
  config/evaluation.test.ts  Evaluation flag parsing
  infra/evaluation.test.ts   Provisioning, identity, rollback and enabled OpenAPI
  infra/orders.test.ts       Authenticated order contracts and transaction rollback
  infra/order-status.test.ts Lifecycle, permissions, history and rollback
  infra/status-concurrency.test.ts Concurrent transitions and workload release
  infra/status.fixtures.ts   Isolated payment and assignment setup
  unit/payment.test.ts       Signature, clock and configuration checks
  infra/payments.test.ts     Signed HTTP requests against real orders
  infra/payment-concurrency.test.ts Payment races, restart, rollback and retry
  infra/transaction-race.ts  Shared transaction synchronization for tests
  unit/order.transitions.test.ts Transition matrix, roles and prerequisites
  infra/order-concurrency.test.ts PostgreSQL races, separate pools and restarts
  unit/order.fingerprint.test.ts Normalization and previous hash compatibility
  unit/orders.test.ts        Monetary limits, validation and public order JSON
  smoke/orders.mjs           Compiled HTTP flow against isolated services
  smoke/locations.mjs        Compiled rider benchmark against isolated services
  infra/rider-location.test.ts Authorization, geographic queries and failure recovery
  infra/rider-location-concurrency.test.ts Shared Redis and concurrent updates
  infra/rider-availability.test.ts Redis races and PostgreSQL eligibility
  unit/rider-presence.test.ts Heartbeat boundaries and scheduler lifecycle
  infra/auth.fixtures.ts     Isolated test identities and cleanup
  infra/register.test.ts     Registration and duplicate races
  infra/login.test.ts        Login and current profile
  infra/authorization.test.ts Test-only protected routes
  config/env.test.ts         Environment and isolation tests
  config/migrations.test.ts  Migration target guards
  infra/services.test.ts     Dedicated local service tests
  infra/schema.test.ts       PostgreSQL constraints and Prisma persistence
  integration/
    docs.test.ts             Swagger assets and default OpenAPI contract
    health.test.ts           Health and error response tests
    readiness.test.ts        Controlled dependency checks
docker-compose.yml           Local development and test services
prisma.config.ts             Local migration target selection
prisma/schema.prisma         Relational models and enums
prisma/migrations/           Reviewed PostgreSQL migrations
tsconfig.json                Strict checks for source and tests
tsconfig.build.json          Application-only build
```

## AI usage log

- ChatGPT assisted with project planning.
- Codex assisted with initial project scaffolding, configuration, Express middleware, integration tests, documentation, and verification.
- Codex assisted with Compose setup, environment validation, service connections, test isolation, readiness, shutdown handling, infrastructure tests and local verification.
- Codex assisted with Prisma integration, schema design, SQL constraints and migration review, local migration execution, persistence tests and architecture documentation.
- Codex assisted with test-first authentication development, Argon2id and JWT configuration, customer registration, login, profile retrieval, role checks, documentation and local verification.
- Codex wrote and ran tests for evaluation actors and OpenAPI, implemented bulk provisioning and Swagger UI, checked the compiled app and browser UI, measured one local provisioning request and updated the documentation.
- Codex wrote tests before implementing order creation and retrieval, added decimal validation, transactional writes and access checks, updated OpenAPI and ran an automated compiled-app smoke test using synthetic actors.
- Codex wrote failing replay tests, implemented customer-scoped PostgreSQL replay and deterministic fingerprints, updated the smoke test and API documentation, and repeated the concurrent placement tests using isolated services.
- Codex wrote the status tests and implementation, added payment and assignment checks, transactional history, READY events and capacity release, extended Swagger and the smoke test, and verified rollback and competing requests against isolated PostgreSQL.
- Codex wrote failing webhook and OpenAPI tests, implemented signed mock payments, extracted shared numeric and locking helpers, and updated the compiled lifecycle test and documentation. The integration tests exercise PostgreSQL with synthetic provider events. No external payment service was involved.
- Codex reviewed order and payment behavior, limited infrastructure file concurrency, batched fixture cleanup, and added PostgreSQL tests for overlapping notifications, cancellation, acceptance, independent pools, restart and recovery. The test harness controls lock order while PostgreSQL performs all row locks and writes.
- Codex wrote failing rider endpoint and schema tests, implemented the authenticated Redis GEO and heartbeat store, added real Redis integration and concurrency tests, and extended the compiled smoke flow and local benchmark. This stage covered ingestion.
- Codex added tests for the 60-second cutoff, independent cleanup clients, capacity filtering and search expansion. It implemented the Redis presence checks, bounded cleanup and internal candidate selection, and extended the compiled smoke test. That stage left dispatch and reservations for later.
- Codex wrote failing dispatch tests before adding the BullMQ queue, PostgreSQL relay, worker and operator replay command. It extended the compiled smoke test and documented recovery. Tests exercise local services and injected failures. No production load test or real offer creation was performed.
- Codex wrote failing checks for the offers API and dispatch settings, implemented transactional reservations, expiry and reassignment, and added real queue, contention, rollback and recovery tests. That stage used an assignment fixture in the compiled smoke test.
- Codex implemented acceptance, SSE, ETA, support, operational views, deployment files, simulator and optional dispatch policies. It updated the smoke test to use the real acceptance endpoint, ran local load tests and prepared the walkthrough. Automated tests use mocks and local fallback.
- Codex verified live Groq selection against a paid order with an assigned rider and fresh GPS, switched the default to an available model and added a location regression test. Public deployment remains unverified.
