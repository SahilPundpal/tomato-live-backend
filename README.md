# Tomato Live – Order Dispatch and Live Tracking Backend

Tomato Live is a backend project for food delivery dispatch and live order tracking.

The Express application supports customer registration, password login, authenticated profile retrieval, role checks, liveness, dependency readiness and optional evaluation actor generation. Swagger UI documents the available API. Prisma 7 connects to PostgreSQL, and Redis connectivity is available. Order processing, dispatch, tracking, payments and AI support are still planned. See [Architecture](ARCHITECTURE.md) for the authentication flow, data model and transaction boundaries.

## Getting started

Use Node.js 22.18.0 and npm 10.9.3 to match the development environment. For local services, start Docker Desktop with Linux containers and Docker Compose v2 or newer. From the repository root, install dependencies with `npm ci`.

Run `npm run db:generate` after installation and after editing the schema. The ESM TypeScript client is generated into `src/generated/prisma/` and ignored by Git. Generation and validation require no database credentials. The build also generates the client before compiling.

For a fresh checkout, copy `.env.example` to `.env` once. In PowerShell use `Copy-Item .env.example .env` only if the file is absent. Choose two different URL-safe local passwords and replace each placeholder in both its password field and the corresponding URL. Keep this ignored file private. The PostgreSQL image initializes passwords only when the volume is empty.

On a fresh copy of the template, generate a local signing key with the following command. It fills only an empty `JWT_SECRET=` line and prints no key. Skip this step if you already have a key.

```sh
node -e "const fs=require('node:fs'), s=fs.readFileSync('.env','utf8'); if (/^JWT_SECRET=$/m.test(s)) fs.writeFileSync('.env',s.replace(/^JWT_SECRET=$/m,'JWT_SECRET='+require('node:crypto').randomBytes(32).toString('hex')))"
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

PostgreSQL is the intended store for durable orders and transactional assignments. Redis will support short-lived location data and dispatch queues. The app runs on the host. Compose project `tomato-live` binds every published port to `127.0.0.1`.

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

Invalid configuration stops startup before opening sockets. When a configured dependency is offline, HTTP still starts. Prisma and readiness share one PostgreSQL pool. Connection acquisition allows three seconds, SQL statements have a ten-second server timeout and the readiness query keeps a one-second client timeout. The Redis client starts connecting in the background, with a 1.5-second connection timeout, one-second command timeout and reconnect delays capped at two seconds. Offline commands fail immediately. Each readiness request checks both services again, allowing recovery without a restart.

On SIGINT or SIGTERM the server stops accepting new requests, drains existing requests, then closes the pool and Redis client. Duplicate signals do not repeat cleanup. A ten-second deadline bounds shutdown.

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

Use the npm scripts so `prisma.config.ts` can select the intended local target. Development requires loopback port 5432 and database `tomato_live`. Test commands use the same isolation checks as the infrastructure tests. Production mode and remote migration targets are rejected.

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
npm run infra:test:down
```

The suite explicitly selects test mode and reads local settings from the environment or `.env`. It only accepts loopback targets on ports 5433 and 6380, requires the test database name and rejects URL query options. It compares configured development targets after normalizing host aliases, ports and database names. Changing Redis credentials or database index does not isolate a Redis server. Schema tests roll back their own PostgreSQL transactions and check specific SQL errors. The Redis test deletes only its own unique, expiring key. Stopping tests preserves both test volumes.

Authentication and evaluation tests create unique accounts and remove only their own profiles and users. For production, run `npm run build` followed by `npm start`. Supply `NODE_ENV=production`, both service URLs, `JWT_SECRET` and any custom `JWT_EXPIRES_IN` or `PORT` through the deployment environment. The start script does not load the development `.env` file. To check the compiled server locally after building, run `node --env-file=.env dist/server.js`.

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

All fields are required. To bound resource use, each count accepts integers from 0 to 1,000 and `rider_capacity` accepts integers from 1 to 100. The simulator example uses 100 riders, 10 restaurants and 300 customers with capacity 2. Each zero count produces an empty array. Three zeros skip database work. Coordinates must be finite numbers with latitude from −90 to 90 and longitude from −180 to 180. Numeric strings, extra fields and role overrides return HTTP 400 `VALIDATION_ERROR`. There is no ADMIN option.

Each call creates fresh active accounts with no password. Use their tokens immediately with `/api/auth/me`. JWT subjects always identify users. Customer IDs match `user.id`, rider IDs match `user.riderId` and restaurant IDs match `user.restaurantId`. Restaurant pickup points are within approximately 500 metres of `near`. Riders start with zero active orders and reserved offers. They will need valid location updates before dispatch eligibility. Location ingestion and dispatch are future work.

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

## Project structure

```text
src/
  app.ts                     Express setup and route registration
  server.ts                  HTTP listener and connection lifecycle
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
  modules/evaluation/        Simulator account generation and nearby pickup points
  docs/                      OpenAPI paths, schemas and example payloads
  types/express.d.ts         Typed request identity
  utils/                     Password, JWT and public error utilities
tests/
  unit/                      Password, JWT, coordinate and input checks
  config/evaluation.test.ts  Evaluation flag parsing
  infra/evaluation.test.ts   Provisioning, identity, rollback and enabled OpenAPI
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
