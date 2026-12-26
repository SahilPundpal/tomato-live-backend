# Tomato Live architecture

## Current runtime

Tomato Live is a modular monolith. Express exposes `GET /health` for liveness and `GET /ready` for dependency checks. Authentication, evaluation actors, order placement, retrieval, signed payment webhooks and status transitions use the shared database module. A background relay and worker deliver READY events, reserve capacity and expire rider offers. Riders accept offers through the API. Customers track orders over SSE and can ask about current facts.

```mermaid
flowchart LR
    HTTP[HTTP requests] --> App[Express]
    App --> Accept[Rider acceptance]
    Accept --> Prisma
    App --> Tracking[Customer SSE]
    Tracking --> Redis
    Tracking --> Prisma
    App --> Support[Support and operations]
    Support --> Prisma
    Support --> Redis
    Support -->|Filtered intent| Groq[Groq tool selection]
    App --> Health[Liveness]
    App --> Ready[Readiness]
    Ready --> Pool[Shared pg.Pool]
    Ready --> Redis[(Redis)]
    App --> Locations[Rider locations]
    Locations --> Auth
    Locations --> Redis
    App --> Auth[Authentication]
    Auth --> Prisma
    App --> Orders[Order placement, retrieval and transitions]
    Orders --> Prisma
    App --> Payments[Signed mock payments]
    Payments --> Prisma
    App --> Evaluation[Optional evaluation actors]
    Evaluation --> Prisma
    App --> Docs[Swagger UI and OpenAPI]
    Prisma[Prisma Client] --> Adapter[PrismaPg]
    Adapter --> Pool
    Pool --> DB[(PostgreSQL)]
    DB -->|Committed READY event| Relay[Outbox relay]
    Relay -->|Publish| Queue[BullMQ in Redis]
    Queue --> Worker[Dispatch worker]
    Worker -->|Recheck event and order| Prisma
    Worker --> Selection[Nearest eligible riders]
    Selection --> Redis
    Selection --> Prisma
    Worker -->|Reserve or release| DB
    Worker -->|Expiry or retry| Queue
```

The server validates configuration before listening. Importing the Express app opens no sockets. Each server process owns one database module with a pool of up to ten connections. Prisma uses that pool through `PrismaPg` with `disposeExternalPool: false`. Connections open on demand. The server entry point owns one relay and worker per process. Development watch restarts the process. No worker is registered by route imports. Shutdown stops polling, cleanup, HTTP intake and new worker jobs. It waits for outstanding operations and closes the dedicated BullMQ connections before closing the shared Redis client and Prisma pool. A 30-second deadline bounds the drain. A forced exit relies on lease and stalled-job recovery.

A one-second limit on every query would also affect future transactions. Only the readiness query retains that client limit. Each readiness probe has a 2.5-second overall deadline, including pool wait. A probe deadline bounds the HTTP response and does not cancel underlying work. Pool acquisition allows three seconds and PostgreSQL statements have a ten-second limit. Prisma interactive transactions have a three-second maximum wait and a ten-second timeout. Tune these limits and the aggregate pool size against deployment connection budgets and measured latency before scaling.

PostgreSQL holds durable identities, orders, financial events and dispatch decisions. Redis stores latest rider positions and heartbeats. BullMQ uses a dedicated producer connection with a two-second command timeout and offline queuing disabled. The worker owns its normal and blocking connections with unlimited connection retries. The HTTP readiness probe still tests PostgreSQL and the shared Redis client. It does not measure dispatch backlog. PostgreSQL remains authoritative for accepting assignments. A nearby rider in Redis may already be at capacity.

## Authentication and authorization

Startup validates the JWT settings before creating service connections. The application factory accepts the server's Prisma Client and decoded signing key. Health-only tests omit these dependencies. Importing the app never creates a database client. Prisma CLI commands use separate infrastructure validation.

### Registration and login

1. The auth router selects a controller. Strict Zod schemas reject extra fields, normalize names and email, and preserve the submitted password exactly.
2. Registration hashes the password asynchronously, supplies the CUSTOMER role explicitly and selects only public fields. The unique database email index resolves concurrent attempts. Only Prisma P2002 failures identifying that index or the email field produce HTTP 409.
3. Login fetches the password hash and activity flag alongside the public fields. A successful verification on an active account issues a JWT. Passwords and hashes are excluded from the response and the token.
4. The centralized error handler maps known failures to fixed public messages. Unexpected database errors produce a generic HTTP 500. Authentication responses use `Cache-Control: no-store`.

Argon2id uses an automatically generated salt per hash, 32 MiB of memory, three passes and one lane. This keeps per-operation memory bounded while exceeding the 19 MiB, two-pass baseline in the [OWASP password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#argon2id). Hashing runs asynchronously. Concurrent attempts still consume memory and worker capacity. Benchmark on deployment hardware before tuning.

Unknown emails and null-hash accounts perform one full Argon2id hash and discard it. Inactive accounts with credentials still perform password verification. These paths use the same 401 message as a wrong password. This limits obvious timing differences without guaranteeing identical response times. The required duplicate-registration conflict can reveal that an email is already registered.

### Signed identity

`issueToken` signs with HS256 using 32 random bytes supplied as hex. The subject is the User UUID. The other claims are the Prisma role, issued-at and expiration timestamps, issuer `tomato-live-backend` and audience `tomato-live-api`. The default lifetime is 24 hours. Only HS256 is accepted. The verifier checks the signature and registered claims with jose, then validates the UUID, role, timestamps and expected claim shapes before using the identity.

`authenticate` reads the Bearer header, verifies the token and fetches the current user by subject. A missing or inactive user or changed role invalidates access immediately. The lookup selects profile IDs and activity only for the relevant role and excludes password hashes. The extra database read allows account changes to take effect during the token lifetime. Database outages remain server errors.

Evaluation actors have a null password hash and use the same token issuer. Password login fails for these accounts. Protect tokens in transit with HTTPS and keep signing keys separate by environment. Replacing the single key invalidates outstanding tokens. There is no refresh flow, individual token revocation list or rate limiter at this stage.

### Role and ownership

`requireRole` checks only the authenticated identity. An absent identity yields 401. An authenticated role outside the explicit allowlist yields 403, including ADMIN unless listed. Tests exercise the combinations on a separate Express instance.

`GET /api/orders/:id` authenticates the caller and validates the UUID. The service combines it with the Prisma predicate from `orderReadScope`. A customer must match `customerId`. A restaurant must own the active profile matching `restaurantId`. A rider must own the active profile linked through the order's assignment. An offer alone is insufficient. Only ADMIN has an unrestricted read predicate. A missing profile, inactive profile, inaccessible order or unknown order produces the same 404. Inactive user accounts fail authentication with 401.

The serializer returns selected order and item fields in snake_case. Customers, assigned riders and administrators see the delivery address. Restaurants receive delivery coordinates without the address. Responses exclude account details, payment events, internal IDs for line items, cancellation reasons and idempotency data. Order routes disable caching. Status changes require action permissions in addition to resource visibility.

## Order placement

1. `POST /api/orders` requires an authenticated CUSTOMER. The application takes `customerId` from the verified identity. The controller checks the distinct HTTP headers for a single printable key of up to 128 characters. It rejects comma-joined values. Strict Zod schemas whitelist the restaurant profile UUID, 1–100 items, coordinates and address.
2. Before opening a transaction, the service validates the total, computes the fingerprint and looks up the customer and key. Only a new placement allocates UUIDs. Item UUIDs are sorted before assignment in submission order. Reading by ascending ID reproduces that order without a position column.
3. A single interactive Prisma transaction uses a parameterized PostgreSQL query with `FOR SHARE` on the restaurant and its user. Shared locks allow simultaneous placements and prevent concurrent deactivation of those rows until commit. An unknown profile produces 404. An inactive profile, inactive user or incompatible user role produces 409.
4. The transaction inserts the PLACED order with PENDING payment, bulk inserts its items, records the initial change from null to PLACED by the authenticated customer, and inserts the idempotency record. It reads back persisted values using the same projection as retrieval. The controller returns 201 after commit. Failures roll back all writes. Placement creates no payment event, assignment, offer or dispatch outbox event.

## Order idempotency

### Request fingerprint

The SHA-256 input is a JSON projection of the validated request in fixed field order. It includes the lowercase restaurant UUID, each item's trimmed name, quantity and Decimal-normalized numeric price in submitted order, latitude, longitude and trimmed address. JSON preserves field boundaries. Coordinates retain their validated precision even if PostgreSQL later rounds them to six decimal places. The digest excludes headers, the key, JWTs, generated IDs and timestamps. Only the 64-character hex digest is stored for comparison.

The projection preserves the previous Zod output order and JSON number format, so existing lowercase UUID hashes still match. Earlier placements could preserve uppercase or mixed-case restaurant UUIDs in the digest. On a mismatch the service also checks the submitted spelling and an uppercase spelling. Older mixed-case IDs may require their exact original spelling because the stored UUID loses case and the raw body was never retained. New placements always normalize the UUID. No migration or hash rewrite is required.

### Lookup and replay

After authentication and validation, a lookup by `(customer_id, key)` finds the original order ID and request digest. A different digest produces 409 `IDEMPOTENCY_CONFLICT`. For a match, the service loads the order by both ID and authenticated customer ID, using the same ordered item selection and POST serializer. The second read keeps conflicts cheap and enforces ownership independently of the composite foreign key. A missing or inconsistent reference fails closed with a generic 500.

A match returns 200 and `Idempotency-Replayed: true`. The initial 201 omits the header. A replay returns the original resource in its current state, so later order and payment changes remain visible. It bypasses new-placement availability checks, performs no writes and requires an active authenticated customer. Historical HTTP responses are never stored.

### Competing requests and failure recovery

The initial read avoids new writes on ordinary retries. When simultaneous requests both miss, the unique index `idempotency_records_customer_id_key_key` decides which transaction commits. A loser rolls back its order, items and history before the service queries the shared client again. Only Prisma P2002 for `IdempotencyRecord` with that index or the exact `customer_id`, `key` field pair triggers duplicate recovery. The winning record determines 200 or 409. An unrelated constraint failure or a collision without a visible winner remains a server error. A restaurant becoming unavailable between the initial lookup and placement also prompts one fresh lookup in case a matching order just committed.

Contenders can perform redundant work before rollback. Shared restaurant locks allow other orders to proceed, and the recovery path never loops or waits on an application timer. If no transaction commits, the key remains reusable. If a response is lost after commit, even a different app instance or restarted process can resolve the retry through PostgreSQL. Process-local locks or caches alone cannot coordinate separate pools or survive a restart.

The integration tests synchronize real transactions before their first write, check PostgreSQL unique violations, count committed rows and exercise separate pools. These guarantees apply to order creation. Dispatch uses separate order and rider locks described below.

## Signed mock payments

```mermaid
sequenceDiagram
    participant P as Mock provider
    participant W as Express API
    participant DB as PostgreSQL
    participant R as Restaurant
    P->>W: POST raw JSON and X-Signature
    W->>W: Check transport, signature and timestamp
    W->>W: Decode UTF-8, validate event and exact number
    W->>DB: BEGIN and lock order FOR UPDATE
    W->>DB: Check provider ID, stored total and eligibility
    alt New eligible payment
        W->>DB: Insert PaymentEvent and set PAID with one timestamp
        W->>DB: COMMIT
        W-->>P: 200, order remains PLACED
        R->>W: Authenticated order status request for ACCEPTED
        W->>DB: Separate order transaction checks PAID
        W-->>R: 200 ACCEPTED
    else Missing order, conflict or write failure
        W->>DB: ROLLBACK
        W-->>P: 404, 409 or generic 500
    end
```

### HTTP boundary

The order and payment routers run before the general Express JSON middleware. Order placement retains its JSON reviver. Only the webhook uses `express.raw` with inflation disabled, a 64 KiB limit and an explicit UTF-8 JSON media check. Requests with incompatible transport settings fail before authentication. No JWT middleware runs on this route.

Node's distinct header list must contain exactly one `X-Signature` line. Two comma-separated components supply a safe nonnegative Unix timestamp in seconds and a 64-digit hexadecimal v1 digest. The verifier preserves the timestamp digits and feeds them, a period and the untouched Buffer to HMAC-SHA256 with the exact UTF-8 secret. It validates lengths before comparing decoded buffers with `timingSafeEqual`. Header, time and signature failures share a generic 401. Deployment clocks must agree within the configured tolerance. The default window includes both endpoints at 300 seconds before and after the current whole second.

Only authenticated bytes reach strict UTF-8 decoding, JSON parsing and Zod validation. A shared reviver compares original number tokens with their parsed values before numeric precision can be lost silently. Payment amounts use Decimal equality against the order total. Request fingerprint normalization applies only to order creation. No payment database operation occurs until all input checks pass.

### Atomic payment and replay handling

1. In one interactive transaction take the same parameterized order row lock as status changes. Reject a missing order. Check the exact provider ID before inspecting eligibility so a valid retry of a successful event gets a consistent replay error.
2. Require the exact amount, PLACED, PENDING and no previous payment time. Sample the shared PostgreSQL clock after locking, insert the event and set `paymentStatus`, `paidAt` and `updatedAt`. Event creation and processing times match the payment time. Failure of either write rolls back both.
3. Return success only after commit. Payment changes no order status, history, assignment, rider workload or outbox. Restaurant acceptance remains an independent authenticated action. If acceptance locks first while unpaid, it fails and can be retried after payment.
4. Concurrent requests for one order serialize on that row. A repeated event gets 409 and a different event for an already paid order also gets 409. Different orders can race through their initial lookups. The existing global unique index on `payment_events.provider_event_id` resolves that race across processes and restarts. Only a matching Prisma P2002 for this identity becomes a replay conflict after rollback. Other database failures remain internal errors. No query runs inside a failed transaction.

Deduplication lasts as long as the event records are retained and is independent of timestamp freshness, Redis and process memory. Rejecting replays with 409 means a sender that loses the success response must reconcile the order state. The mock protocol has no external settlement, failed-payment or refund integration. Cancellation that wins the lock first blocks payment. A permitted cancellation after payment preserves the event and PAID state without claiming a refund.

### Verifying payment races and recovery

The infrastructure suite uses one Vitest file worker. Each file can own a ten-connection pool and some scenarios open a second pool. Starting many files together can delay fixture setup beyond the test deadline and leave cleanup racing unfinished requests. The worker limit reduces that pressure without extending test or hook deadlines. Cleanup deletes only the current test's account profiles and users in one transaction after dependent order rows are removed. Each fixture closes its pool and checks that it drained.

For simultaneous requests, the test harness opens the competing transactions before releasing any to acquire order locks. For payment versus cancellation or acceptance, both transactions reach the same lock function before the chosen leader acquires the row. It then lets the follower try the real PostgreSQL lock immediately. The leader continues without waiting for the follower. This exercises both commit orders without sleeps or production control endpoints.

The restart test closes the original webhook pool and recreates the app and Prisma client in the same test process. A fresh signature for the committed ID still yields 409. Separate pools also compete for one payment. If the order update fails after the event insert, rollback frees the ID and retrying that exact event can succeed. These tests exercise local PostgreSQL coordination and do not simulate a host crash or external provider settlement.

## Evaluation actor provisioning

The server passes the parsed `ENABLE_EVAL_ENDPOINTS` flag into the application factory. The default is disabled. In that state `POST /api/eval/actors` returns the standard 404 before body parsing or database access. Explicitly enabling the flag in any environment, including production, allows unauthenticated provisioning. Isolate the competition deployment and its synthetic data from real accounts. Disabling the flag and restarting prevents new requests but leaves existing accounts and issued tokens intact.

1. A strict Zod schema limits each category to 0–1,000 and rider capacity to 1–100. It checks coordinate ranges and rejects role overrides. Three zero counts return empty arrays immediately.
2. The service assigns random UUIDs before insertion. Each user has a unique UUID-based `@example.invalid` address and a fixed role. No password hashing is needed. Riders and restaurants receive separate profile UUIDs linked through `userId`. Rider workload starts at zero. Restaurants use a random bearing and a spherical offset of up to 495 metres, allowing for six-decimal storage. The calculation works at the poles and wraps longitude.
3. The existing JWT utility signs batches of up to 32 users before any transaction begins. Every subject is `User.id`. The response uses `User.id` for customers, `Rider.id` for riders and `Restaurant.id` for restaurants. The latter two match the profile fields in `/api/auth/me`.
4. The shared Prisma Client runs a single `$transaction` with at most three `createMany` operations, inserting users first and then each nonempty profile group. Any failed insert rolls back the entire batch, including uniqueness conflicts. The controller sends the prepared response only after commit, with `Cache-Control: no-store`. Unexpected failures use the generic error handler.

Repeated requests provision distinct identities, so retrying after a lost response can create another batch. The per-request limits do not bound aggregate traffic. Provisioning writes no rider locations or orders. A rider can send the first authenticated location ping immediately.

### Local actor provisioning measurement

One HTTP POST to the compiled production-mode server on Windows 11 with Node.js 22.18.0, Prisma 7.10.1 and the isolated Docker PostgreSQL 16 and Redis 7.4 services returned **HTTP 200 in 1,245.33 ms**. Timing covered the loopback request through parsing the JSON response. The request created 100 riders at capacity 2, 10 restaurants and 300 customers near (21.2514, 81.6296). Subsequent checks verified the stored relationships, all token subjects and a successful profile lookup per role. Cleanup targeted those identities only. This single measurement covers provisioning only. Dispatch performance and sustained throughput remain unmeasured.

## Rider location ingestion

```mermaid
sequenceDiagram
    participant R as Rider
    participant API as Express
    participant DB as PostgreSQL
    participant Cache as Redis
    R->>API: POST /api/riders/{id}/location with JWT and lat/lng
    API->>API: Verify JWT
    API->>DB: Read current user and rider identity
    API->>API: Require active owner, validate UUID and coordinates
    API->>Cache: EVAL on GEO and heartbeat keys
    Cache->>Cache: Check types, TIME, GEOADD, ZADD
    Cache-->>API: Unix milliseconds
    API-->>R: 200 with original point and ISO last_seen_at
```

A rider sends a position every five seconds, including when stationary. At that cadence 100 riders average 20 pings per second. Each request with a valid token still incurs the existing Prisma identity lookup. Loading a related rider can involve multiple SQL reads. The controller uses `req.user.riderId` and `riderIsActive` from this lookup. It performs no further profile lookup and writes no coordinates, heartbeats or location history to PostgreSQL. An account change between authentication and the Redis write can take effect on the next request.

### Latest state and ordering

The server injects one store backed by its existing ioredis client. Tests, smoke checks and benchmarks use random prefixes on the isolated Redis instance. Both keys share the `{riders}` hash tag so multi-key scripts target one cluster slot.

| Key                         | Member             | Value                                            |
| --------------------------- | ------------------ | ------------------------------------------------ |
| `tomato:{riders}:geo`       | Rider profile UUID | Redis GEO position encoded as a sorted-set score |
| `tomato:{riders}:last_seen` | Same UUID          | Unix milliseconds from Redis TIME                |

The store validates the UUID and point before issuing one bounded Lua script. The script checks that both keys are absent or sorted sets before mutation. It computes seconds × 1,000 + floor(microseconds ÷ 1,000), writes longitude before latitude in GEOADD and refreshes ZADD even if GEOADD returns zero. Other clients cannot observe intervening steps. Redis does not undo earlier writes on script errors, so a type mismatch fails before either write. No shared key expires. Each rider uses at most one member per index.

The last ping processed by Redis wins across application instances. Multiple updates in one millisecond can share a timestamp. There is no trusted device sequence number. An older packet arriving late can replace a newer device position. The API echoes the input coordinates. GEOPOS decodes an approximate point from the GEO index, and the tests allow 0.000005 degrees per axis.

### Internal queries and failure handling

`getRiderLocation` reads GEOPOS and ZSCORE in one script so the two values describe one snapshot. Missing data returns null. `findNearbyRiders` runs GEOSEARCH from longitude and latitude with a positive radius up to 100,000 metres. It requests ASC, WITHDIST and WITHCOORD. COUNT defaults to 100 and callers can expand it up to 10,000 to examine more candidates. The search omits ANY to preserve nearest-first selection. These internal methods have no public read endpoint. Restaurant latitudes outside ±85.05112878 remain valid for provisioning, but the search rejects them. Such locations require a separate geographic strategy.

A disconnected client, recognized connection failure or one-second command timeout produces a generic 503. The client reconnects in the background. Offline queuing and automatic resending of unacknowledged commands are disabled to avoid replaying an old position on recovery. A timeout can mean the reply was lost after a successful write. Riders should send their current position on the next interval. Unexpected errors such as a wrong Redis key type return a generic 500. Liveness remains independent of Redis, and readiness probes the shared client.

### Online status

The raw location methods return stored positions. Use `isRiderOnline` for a single presence check and `findNearestEligibleRiders` for selection. No public read endpoint exposes these results.

The store reads GEOPOS, ZMSCORE and TIME in one pipelined Redis transaction for the requested profile IDs. This provides an atomic snapshot of both indexes and the Redis clock. Milliseconds are computed using the same conversion as ingestion. A position must decode to valid coordinates and its heartbeat must be a nonnegative integer millisecond timestamp with `0 <= now - lastSeenAt < 60_000`. Missing entries, future scores and malformed heartbeats fail the check. At 59,999 ms the rider is online. At 60,000 ms the rider is offline even if cleanup has never run. A new ping can restore presence at the same coordinates.

### Bounded cleanup

Every ten seconds the server runs at most one batch of 256 members. The Lua script checks both key types, reads Redis TIME and takes the oldest scores up to and including the cutoff using ZRANGEBYSCORE with LIMIT. It rechecks each score with ZSCORE before removing that UUID from both indexes. Redis executes the whole script without another client interleaving writes. A refresh that runs first moves the score outside the expired range. A refresh that runs second recreates both entries. Several processes may safely run cleanup against the same keys.

The timer starts only in the server entry point. It skips ticks while a batch is running, logs a fixed warning on failure and retries on the next tick. Shutdown cancels the timer and drains the current batch before closing Redis. Heavy expiry bursts can leave a backlog. A GEO member with no heartbeat cannot be discovered by a heartbeat range query. Neither case can make an offline rider eligible.

### Advisory selection

1. Validate the restaurant point, radius in metres, requested limit and optional excluded profile UUIDs. Request at least 32 nearest geographic candidates, or one more than the requested limit if larger, subject to the 10,000-candidate bound.
2. Remove exclusions, order by distance then profile UUID and check the batch against the Redis presence snapshot. Skip moved riders whose coordinates no longer match their search result. This avoids assigning a distance to a different position.
3. Use a Prisma `findMany` query for previously unchecked, online IDs. Require an active profile and an active user with role RIDER. Keep profiles with `activeOrderCount + reservedOfferCount < capacity`. Sets used to remember these checks are local to this search only. Filter the ranked list by ID so database row order cannot affect the result.
4. After a database lookup, check the eligible batch against Redis again. A rider may have moved, disappeared or expired during the lookup. If too few qualify or a distance tie at the cutoff may extend beyond the current result, double GEOSEARCH COUNT and retry. Stop when the radius is exhausted, the result is decided or COUNT reaches 10,000. Return the requested number of nearest matches or fewer if necessary.

These are batched reads. Redis operations do not scale one network round trip per rider, and stale or excluded batches need no profile query. The 40-rider integration case with 39 full profiles required two profile lookups for batches of 32 and 8. Expansion rereads the geographic prefix, and a dense area can have eligible riders or additional ties beyond the hard cap. Redis failures abort selection. There is no fallback to cached availability.

Presence and workload can change again after the last check. Selection only reads state. Dispatch confirms the heartbeat and GEO cell again immediately before locking. No PostgreSQL transaction waits on Redis. A rider may still move or disconnect between stores. PostgreSQL serializes the capacity decision.

## API documentation

The factory builds one OpenAPI 3.0.3 document per app from typed modules in `src/docs`. Shared schemas, health checks, authentication, payments, orders and rider location updates are always documented. The same decision that mounts evaluation includes its tag, path and schemas. New modules can add paths and schemas to `openapi.ts`. These definitions compile with the application and require no runtime source scanning.

`/docs` serves Swagger UI and its assets locally. It loads `/openapi.json` and uses the same-origin server `/`. The profile, rider location and all three order operations declare Bearer authentication. The webhook requires a signature header and declares no Bearer security. Authorization persistence and remote validation are disabled. Tests validate both flag states with Swagger Parser and check key contract fields against the expected API.

## Relationships

The diagram shows database cardinality. A customer is a User acting in the customer role. The two customer-scoped records reference their customer through the order.

```mermaid
erDiagram
    User ||--o| Restaurant : owns
    User ||--o| Rider : has
    User ||--o{ Order : places
    Restaurant ||--o{ Order : receives
    Order ||--o{ OrderItem : contains
    Order ||--o{ PaymentEvent : records
    Order ||--o{ RiderOffer : generates
    Rider ||--o{ RiderOffer : receives
    RiderOffer ||--o| Assignment : confirms
    Order ||--o| Assignment : has
    Rider ||--o{ Assignment : handles
    Order ||--o{ OrderStatusHistory : tracks
    User o|--o{ OrderStatusHistory : changes
    Order ||--o{ IdempotencyRecord : identifies
    Order ||--o{ DispatchOutbox : emits
    Order ||--o{ SupportLog : classifies
```

### Data and guarantees

All models have database defaults for UUIDs and use timezone-aware timestamps with millisecond precision. Evaluation inserts supply their own UUIDs. Prisma maps camelCase fields to snake_case columns. Prisma maintains `updatedAt` on mutable records. Direct SQL updates must set that timestamp themselves. Foreign keys restrict deletion of referenced records. Prefer deactivation for users, riders and restaurants with history.

| Model              | Responsibility and database rules                                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| User               | Unique trimmed lowercase email, role and active flag. Login accounts store Argon2id hashes. A generated evaluation identity can use a unique email with a null hash. Login rejects null hashes.              |
| Restaurant         | One profile per user with pickup coordinates. Latitude is within ±90 and longitude within ±180, stored to six decimal places.                                                                                |
| Rider              | One profile per user. Positive capacity defaults to two. Active and reserved counts start at zero and must remain nonnegative with their sum at most capacity.                                               |
| Order              | Customer, restaurant, destination, total, lifecycle timestamps and cancellation details. Starts PLACED with payment PENDING. Delivery coordinate bounds match pickup bounds.                                 |
| OrderItem          | A snapshot of name, integer quantity and unit price. Line totals are calculated from the snapshot.                                                                                                           |
| PaymentEvent       | Unique provider event string, associated order, event type, amount and optional processing timestamp. No signatures, secrets or raw payment payloads.                                                        |
| RiderOffer         | One attempt per row. Expiry must follow the offer time. Separate partial unique indexes limit PENDING and ACCEPTED rows to one each per order. Expired and rejected attempts remain available.               |
| Assignment         | Unique order and unique offer, with completion time for history. A composite foreign key binds the offer ID, order ID and rider ID to a single offer.                                                        |
| OrderStatusHistory | Previous and resulting status, timestamp and optional actor. Initial placement has no previous status. System actions may omit the actor.                                                                    |
| IdempotencyRecord  | A customer-scoped key of up to 128 characters, request digest up to 64 characters and the resulting order. A composite foreign key enforces customer ownership.                                              |
| DispatchOutbox     | A UUID per event, attempt count, schedule, lease, processing time and optional bounded error summary. Attempts cannot be negative. Only PROCESSING rows have a lease, and every PROCESSING row requires one. |
| SupportLog         | Intent, optional delay classification and AI or fallback source. The order and customer must match. Raw conversations are omitted.                                                                           |

The unique pairs on orders and triples on offers provide the exact keys PostgreSQL requires for composite references. Prisma exposes `RiderOffer.assignments` as a list for the composite relation. The unique assignment offer ID limits it to zero or one row without another redundant unique index. A rider can have multiple assignments. There is no second rider field on Order.

### Money and input boundaries

Unit prices use `numeric(9,2)`. Order totals and payment amounts use `numeric(12,2)` in rupees. The order JSON parser checks the original numeric literal for lost precision. Zod rejects invalid prices before PostgreSQL can round them. Each line multiplies a Prisma Decimal price by an integer quantity from 1 to 999. Decimal addition produces the total. Totals exceeding 9,999,999,999.99 fail before any write. Zero is valid and leaves payment pending. The serializer converts stored amounts to JSON numbers only at the response boundary. Synthetic assessment prices come from the request. Production pricing would require an authoritative catalogue.

The application must normalize and validate email, enforce role and profile compatibility, authorize actors, validate lifecycle transitions and write status history in the same transaction. A foreign key verifies a user exists but cannot establish the user's role. Payment processing must verify the provider signature and replay window before recording the event and applying its effect in one transaction.

### Important indexes

- Orders support customer timelines and restaurant queues filtered by status. A partial index on ready time and ID narrows dispatch candidates to READY orders. Dispatch excludes assigned orders.
- Offers support order history, rider inboxes by status and expiry, and a partial expiry scan for pending attempts. Expiration requires a status update. No index predicate depends on the current clock.
- Assignments use rider and completion time for active lookups. Unique order and offer indexes prevent duplicate confirmations.
- Order items, payment events and history support order lookups. History and payment indexes include creation time. Support logs index delay reason and time.
- Partial indexes cover due pending outbox events and expired processing leases. Event IDs provide deterministic tie breakers for scheduling.

## Order lifecycle

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED : Owning restaurant, PAID
    PLACED --> CANCELLED : Owner, restaurant or admin
    ACCEPTED --> CANCELLED : Restaurant or admin
    ACCEPTED --> READY : Owning restaurant
    READY --> PICKED_UP : Assigned rider
    PICKED_UP --> DELIVERED : Assigned rider
    DELIVERED --> [*]
    CANCELLED --> [*]
```

`POST /api/orders/:id/status` authenticates first, validates the UUID and strict JSON body, then checks the requested action against the caller's role. A forbidden role gets 403 regardless of order existence. PLACED is a recognized state but never a legal destination. Missing or inaccessible resources return 404. The policy in `order.transitions.ts` rejects skipped, reversed, repeated and terminal transitions with 409. A customer may cancel only their own PLACED order. The restaurant and admin cancellation window closes at READY. The optional reason is stored only on cancellation.

### Transaction and lock order

1. The status service opens an interactive Prisma transaction and uses a parameterized PostgreSQL `SELECT ... FOR UPDATE` on the order. After waiting it reads the current state with the role-specific ownership predicate. A competing action must evaluate the newly committed state. Independent application processes share this protection.
2. Recheck the active user and role under a shared lock. For a restaurant, also protect the active owned profile with a shared lock. For a rider, lock the matching assignment for update and its accepted offer for share, then lock the active rider for update. The composite foreign key binds all three offer, order and rider IDs. A pending offer has no authority. An accepted offer remains evidence of confirmation after the original response deadline.
3. Check transition eligibility and prerequisites. The database must show PAID for acceptance even at a total of zero. Clients cannot set payment or timestamps. A completed assignment cannot authorize a new pickup or delivery. A repeated delivery by the original rider returns 409.
4. Sample the PostgreSQL clock after lock acquisition, keeping the value at least as recent as prior lifecycle and payment times and advancing `updatedAt` by at least one millisecond. Set only the destination timestamp and applicable cancellation reason. Append one history row with the previous state, destination, authenticated User UUID and the same timestamp. Initial placement uses the order's creation timestamp.
5. Apply any READY or delivery effects below before committing. A failed write rolls everything back. GET and idempotent placement replay use the same projection, including populated lifecycle timestamps. The transaction contains no network calls to other services, Redis or job publishers.

Dispatch writers lock the order first and follow the same relative order for related assignment, offer and rider records. Locking serializes competitors for the same order and deliveries for one rider, while unrelated orders can progress independently. The trade-off is additional database reads and potential lock waits. Test barriers run before exclusive locks to avoid making competitors wait for one another while holding the target row.

### READY and delivery effects

ACCEPTED → READY inserts an `ORDER_READY` outbox row with PENDING status, zero attempts and an availability time for immediate processing. The transition lock and state check admit one initial event, and each later expiry can create a fresh event. The transaction records durable intent. It never selects a rider or publishes a job.

Pickup requires an open assignment and leaves workload unchanged. Delivery compares the locked rider's active count with their open assignment count. A mismatch returns 409 and rolls back the transition. Guarded updates set `completedAt` once, matching `deliveredAt`, and decrement a positive active count once. Both must affect one row. Reservations and other assignments are preserved. The next delivery waiting on the rider sees the previous commit before recounting.

### Integration boundaries

The compiled lifecycle test pays through the signed webhook, waits for a real PENDING offer, then reads it via the rider API. It accepts the offer over HTTP, checks tracking and support, then completes the delivery. Isolated order tests can still seed payment, offer and assignment state.

## Dispatch delivery and recovery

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

### Publication

1. The HTTP transaction commits an order, history and event together. The restaurant can finish its request even when Redis is unavailable or candidate lookup is slow. A relay that starts later finds the durable event.
2. Once the producer connects, each process runs one poll at a time. A single PostgreSQL statement selects due PENDING rows and expired PROCESSING rows in due-time and UUID order using `FOR UPDATE SKIP LOCKED`. It sets PROCESSING, increments attempts and returns the new expiry and attempt. PostgreSQL supplies the clock. This statement commits before any Redis call. Other instances can take different rows.
3. The relay publishes the bounded batch concurrently and waits for every result before the next poll. Each dispatch job carries only `{ eventId, orderId }` and uses `dispatch-<event UUID>` as its BullMQ ID. Every redispatch gets a new event UUID. Expiry jobs carry only the offer ID and use `expire-<offer UUID>`.
4. Only a confirmed queue write allows PROCESSED. Both acknowledgement and retry require the matching event, PROCESSING status, attempt and exact unexpired lease. A failed publication returns the row to PENDING with a fixed error and a one-second exponential delay capped at five minutes. Publication retries continue while needed. Failure to finalize leaves the lease recoverable.

### Worker and failure windows

Delivery is at least once. A timeout can conceal a successful write. A crash after publish but before acknowledgement can also cause replay. A retained job ID suppresses another insertion, but removal or Redis loss ends that protection. The worker may run before acknowledgement, so it checks the event and order together regardless of relay status. Invalid payloads fail without automatic retries. Missing or mismatched events, unpaid or non-READY orders, assignments and pending offers stop processing.

The processor checks that the event is the latest ORDER_READY for the order and passes the restaurant coordinates to `findNearestEligibleRiders`. The default `DISPATCH_RADIUS_METRES` is 5,000. Selection first excludes riders in the last 10,000 offers. If every available alternative was tried, the next rotation starts with the least recently offered rider. Candidates retain distance order for ties. A delivery attempts at most ten candidates and tries the next on stale position, ineligibility or lost capacity. If none can be reserved, the job moves to delayed with its lock token for 2, 4, 8, 16 and then 30 seconds. This spends no failure attempts.

If a worker dies, its job lock expires and BullMQ's stalled-job check can make the job available again. Repeated stalls or exhausted processing retries can leave failed jobs. Automatic retries use exponential backoff. Failed and completed retention is bounded by count. A Redis loss after PROCESSED leaves no pending publication in PostgreSQL. Use Redis persistence and a no-eviction policy, monitor overdue leases, failed jobs and READY age, and follow the [operator replay procedure](README.md#recover-dispatch-work) after an incident. Recovery uses the durable event and checks eligibility again. Automatic recovery also covers acknowledged events.

The [configuration and startup guide](README.md#asynchronous-dispatch) lists validated limits. Run `npm run dev` or build and use `npm start` for one application instance.

### Reservation, expiry and recovery

1. Recheck the heartbeat and the in-radius GEO cell before starting each transaction. Lock the order with FOR UPDATE. Check the latest event again, paid READY state, no assignment and no PENDING offer. A pending row awaiting expiry still owns a slot and prevents another insertion. Lock only one candidate per transaction. Lock the rider for update and its associated account for share. Require an active rider profile and an active RIDER user.

2. Increment `reserved_offer_count` conditionally on `active_order_count + reserved_offer_count < capacity`. Read PostgreSQL `clock_timestamp()` at millisecond precision after locking. Use the same instant for creation and offered time and add exactly 30,000 ms for expiry. Insert the PENDING row and commit together. Constraints enforce nonnegative counters, combined workload at most capacity, expiry after offer time and one pending offer per order. Insertion failure rolls back the increment. There is no assignment write.
3. After commit, enqueue a delayed expiry job. The queue's timer is a wakeup. The handler locks the order, the exact PENDING offer and its rider in that order. It samples the database clock after locking. An early job waits for the remaining interval. At or after the deadline, conditionally mark the row EXPIRED, decrement one positive reservation and insert a new ORDER_READY event for a still-eligible order in the same transaction. A missing reservation aborts all three changes. Duplicate timers see a terminal row. An old timer can never act on a new offer ID.
4. Every two seconds, reconciliation visits at most `DISPATCH_BATCH` rows per index, independently for pending expiry and READY orders. Each pass fixes a database time cutoff and advances by timestamp and UUID even past healthy or failed rows, then wraps. The expiry sweep can run without Redis. It closes the crash window between reservation commit and timer creation. The redispatch event survives a crash between expiration and publication.
5. For each paid unassigned READY order without a pending offer, inspect the latest event. Preserve pending and leased work. Restore a missing or failed event under the order lock. Republish a missing Redis job under its original ID. Leave waiting, active and delayed jobs alone. Retry completed or failed jobs only after a conditional 30-second cooldown on the published event across replicas. Queue operations execute outside database transactions. Redis loss also removes positions, so riders must resume heartbeats.

### Rider offer reads and remaining limits

`GET /api/riders/:id/offers` requires the active rider's own profile UUID and a Bearer token. The no-store response contains only `offer_id` and `order_id` pairs for PENDING rows with `expires_at > clock_timestamp()`, ordered by deadline and offer ID. It returns an empty array inside `offers` when none qualify. This query uses the rider, status and expiry index and needs no Redis read.

The API cutoff is exact. Capacity release and redispatch can lag under load or during outages. Long-lived READY orders accumulate history. Database checks protect the numeric bounds, while the transaction maintains the relationship between counters and offers. The current status policy disallows cancellation after READY.

Codex assisted with the transaction design, implementation, tests, documentation and local measurements. The integration tests use isolated services and controlled state for most deadlines, plus one real 30-second queue cycle.

## Offer acceptance

```mermaid
sequenceDiagram
    participant R as Owning rider
    participant API as Rider endpoint
    participant DB as PostgreSQL
    participant T as Tracking hub
    R->>API: POST offer acceptance
    API->>DB: Discover order for rider and offer
    API->>DB: BEGIN and lock order, pending offer, rider and account
    API->>DB: Recheck active owner, READY, PAID and no assignment
    API->>DB: Accept only if clock_timestamp() is before expiry
    alt Valid reservation
        API->>DB: Decrement reserved, increment active, insert assignment
        API->>DB: COMMIT
        API->>T: Invalidate order
        API-->>R: 200 with assignment and READY
    else Lost race or missing slot
        API->>DB: ROLLBACK
        API-->>R: 409
    end
```

`src/modules/riders/accept.ts` scopes discovery to the bearer profile. It locks the account for share and rider for update. The discovery read grants no authority. The deadline comparison uses the actual instant sampled after lock waits. Only the recorded response time is truncated to milliseconds. A duplicate is a safe conflict. A failed assignment insert rolls back the offer and both counters. Acceptance adds an assignment and preserves status history. The existing assigned-rider state transitions take over from here.

### Expiry and reassignment

```mermaid
flowchart TD
    Wake[Delayed job or PostgreSQL sweep] --> Lock[Lock order then pending offer then rider]
    Lock --> Pending{Still pending?}
    Pending -->|No| Done[No counter change]
    Pending -->|Yes| Due{Database deadline reached?}
    Due -->|No| Later[Defer remaining interval]
    Due -->|Yes| Expire[Expire offer and release one reservation]
    Expire --> Eligible{Still paid READY and unassigned?}
    Eligible -->|Yes| Outbox[Insert fresh event in same transaction]
    Outbox --> Commit[Commit]
    Eligible -->|No| Commit
    Commit --> Relay[Relay picks up any new event]
    Relay --> Worker[Worker rotates eligible candidates]
```

A row either changes from PENDING to ACCEPTED or from PENDING to EXPIRED. No timer subtracts an active delivery. The READY repair query loads the latest event and eligibility with one bounded page query and a lateral lookup. Healthy Redis jobs avoid an extra event read. Stale hints cannot create an assignment because dispatch revalidates under the order lock.

## Live tracking

```mermaid
sequenceDiagram
    participant C as Customer
    participant B as API instance B
    participant D as PostgreSQL and Redis GEO
    participant P as Redis PubSub
    participant A as API instance A
    C->>B: GET track with Bearer
    B->>D: Verify customer and read owned order
    B->>P: Subscribe once per active process
    B-->>C: Snapshot
    A->>D: Commit assignment, status or GPS update
    A->>P: Publish changed order or rider ID
    P-->>B: Invalidate watched orders
    B->>D: Refresh facts in batches
    B-->>C: Named update with full facts and timestamp
    B-->>C: Final status and end
```

`src/modules/tracking/stream.ts` groups responses by authorized order. The Redis subscriber has its own connection, shared across streams. Order ownership is immutable through this API. The stream checks authorization on connect and reconnect. Long-lived connections do not continuously revalidate the bearer. A 25 ms coalescing window and batches of 100 orders bound read fan-out. Fresh locations come only from active assignments. Pub/Sub carries IDs. Other customer records and credentials never enter the payload.

After subscribing, after Redis reconnect, and every five seconds, the hub refreshes watched state to cover missed notifications. A process without a Redis client uses a one-second repair interval. Multiple changes can collapse into one full update. This is a current-state stream, so clients needing every transition should consult durable history. The hub closes terminal streams, drops backpressured sockets, clears timers and disconnects the subscriber when idle. Server shutdown closes the hub before disposing shared resources.

## Grounded support and delays

```mermaid
flowchart TD
    Customer --> Auth[Authenticate and check customer ownership]
    Auth -->|Denied| Reject[HTTP error]
    Auth -->|Allowed| Key{Groq key available?}
    Key -->|Yes| Model[Send filtered intent and fixed tool schemas]
    Model --> Validate{Allowlisted names and empty arguments?}
    Validate -->|Yes| Call[Provider selection]
    Key -->|No| Fallback[Local intent selection]
    Validate -->|No or provider error| Fallback
    Call --> Tools[Execute tools bound to authorized order]
    Fallback --> Tools
    Tools --> Facts[PostgreSQL records and fresh Redis positions]
    Facts --> Answer[Template answer, facts, source and tool names]
```

`src/modules/support/support.ts` bounds requests to 500 characters, one provider round and five allowed tools. It excludes raw identifiers and question text from the provider prompt. A shared read under the customer and order IDs supplies consistent tool results. Only local templates produce factual text. `tracking/facts.ts` also supplies ETA and delay classifications to SSE and the admin view. See [README](README.md) for thresholds and examples. Model availability and generated tool selection require a live credential to test.

## Optional policies and scaling

- A Redis script atomically increments a per-subject counter and sets its first-hit TTL. Registration and login share an IP quota, and support uses the authenticated customer. If the store fails, the application continues serving requests. Use ingress quotas as a second layer.
- `DISPATCH_BATCHING` filters candidates under the rider lock. An existing open assignment or pending reservation counts as work. Pair only READY orders with pickups within 750 m and deliveries within 1.5 km. Try the older pickup first and compare both drop-off sequences. Pick the shorter feasible route that adds at most 1.5 km to either onboard trip. Limit workload to the smaller of two and rider capacity. The second compatible acceptance can return a suggested route. This is a reservation-time heuristic. Pickup can progress before the second acceptance, and route order is advisory.
- `DISPATCH_SURGE` samples the oldest 250 paid READY orders without a pending offer or assignment. Count nearby pickups inside the base radius and compare with spare slots from eligible nearby riders. When demand exceeds that estimate, expand the search once to 1.5 times the radius capped at 100 km. Nearest-candidate order, offer rotation, locks and capacity checks remain. The sample can miss a local spike. Route compatibility may reduce real supply. Both policies default off.
- 50,000 daily orders average 0.58/s. Even 100 riders add roughly 20 pings/s plus polling. Use [measured results](README.md#local-measurements) as a short local baseline. Monitor READY age, oldest unclaimed event, expiry lag, pool waits, Redis latency, live streams and fallback rate by replica. Each process adds ten possible PostgreSQL connections plus Redis connections. Budget all replicas against managed limits and reserve headroom for migrations. The hot identity check joins current user and profiles once. It still checks account activity and signed role on every request.
- Before wider rollout, measure peak traffic and long-lived SSE fan-out across hosts, instrument slow SQL, calibrate travel times, shard regional GEO keys if needed and separate worker processes when their load warrants it. Revisit the bounded candidate window, offer history retention and stream reauthorization for long sessions.

## Migration and dependency decisions

Local migration scripts select a verified local Compose database. SQL diffs are proposals for review. Preserve custom checks and partial indexes when changing the schema, and add new migration files for subsequent changes. Test fixtures use isolated local services and roll back their transactions. The separate `db:production:deploy` command requires production mode and uses the injected database URL with `prisma migrate deploy`. The CLI ships as a production dependency for this release step.

Prisma CLI, client and adapter are pinned together on 7.10.1. npm overrides under Prisma and its configuration package select patched 3.x versions of mysql2 and effect for the CLI dependency tree. Review these overrides on the next Prisma upgrade. The application uses PostgreSQL only.
