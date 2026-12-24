# Tomato Live architecture

## Current runtime

Tomato Live is a modular monolith. Express exposes `GET /health` for liveness and `GET /ready` for dependency checks. Authentication, evaluation actors, order placement and order retrieval use the shared database module. Order transitions, payments, queue workers, live tracking and AI integrations are future work.

```mermaid
flowchart LR
    HTTP[HTTP requests] --> App[Express]
    App --> Health[Liveness]
    App --> Ready[Readiness]
    Ready --> Pool[Shared pg.Pool]
    Ready --> Redis[(Redis)]
    App --> Auth[Authentication]
    Auth --> Prisma
    App --> Orders[Order placement and retrieval]
    Orders --> Prisma
    App --> Evaluation[Optional evaluation actors]
    Evaluation --> Prisma
    App --> Docs[Swagger UI and OpenAPI]
    Prisma[Prisma Client] --> Adapter[PrismaPg]
    Adapter --> Pool
    Pool --> DB[(PostgreSQL)]
```

The server validates configuration before listening. Importing the Express app opens no sockets. Each server process owns one database module with a pool of up to ten connections. Prisma uses that pool through `PrismaPg` with `disposeExternalPool: false`. Connections open on demand. Shutdown drains HTTP, disconnects Prisma and ends the pool once in a `finally` block. Redis closes in parallel. A ten-second shutdown deadline bounds cleanup.

A one-second limit on every query would also affect future transactions. Only the readiness query retains that client limit. Each readiness probe has a 2.5-second overall deadline, including pool wait. A probe deadline bounds the HTTP response and does not cancel underlying work. Pool acquisition allows three seconds and PostgreSQL statements have a ten-second limit. Prisma interactive transactions have a three-second maximum wait and a ten-second timeout. Tune these limits and the aggregate pool size against deployment connection budgets and measured latency before scaling.

PostgreSQL holds durable identities, orders, financial events and dispatch decisions. Redis currently provides connectivity and persistence checks. Future Redis GEO data will hold frequent rider positions, and future queue clients will use separate connections as needed. PostgreSQL remains authoritative for accepting assignments. A nearby rider in Redis may already be at capacity.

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

The serializer returns the selected order and item fields in snake_case. Customers, assigned riders and administrators see the delivery address. Restaurants receive delivery coordinates without the address. Responses exclude account details, payment events, internal IDs for line items and idempotency data. Both routes disable caching. Future write operations will need their own permission checks in addition to resource visibility.

## Order placement

1. `POST /api/orders` requires an authenticated CUSTOMER. The application takes `customerId` from the verified identity. The controller checks the distinct HTTP headers for a single printable key of up to 128 characters. It rejects comma-joined values. Strict Zod schemas whitelist the restaurant profile UUID, 1–100 items, coordinates and address.
2. Before opening a transaction, the service computes the total, fingerprints the validated body with SHA-256 and allocates UUIDs. Item UUIDs are sorted before assignment in submission order. Reading by ascending ID reproduces that order without a position column.
3. A single interactive Prisma transaction uses a parameterized PostgreSQL query with `FOR SHARE` on the restaurant and its user. Shared locks allow simultaneous placements and prevent concurrent deactivation of those rows until commit. An unknown profile produces 404. An inactive profile, inactive user or incompatible user role produces 409.
4. The transaction inserts the PLACED order with PENDING payment, bulk inserts its items, records the initial change from null to PLACED by the authenticated customer, and inserts the idempotency record. It reads back persisted values using the same projection as retrieval. The controller returns 201 after commit. Failures roll back all writes. Placement creates no payment event, assignment, offer or dispatch outbox event.

The database unique index on `(customer_id, key)` permits the same key across customers. Only a Prisma P2002 matching that constraint during the key insert becomes `IDEMPOTENCY_CONFLICT` (409). A losing transaction rolls back even if its order and items have already been inserted. Other database failures use a generic 500. The stored hash is provisional. This stage does not compare payloads or replay a prior response.

## Evaluation actor provisioning

The server passes the parsed `ENABLE_EVAL_ENDPOINTS` flag into the application factory. The default is disabled. In that state `POST /api/eval/actors` returns the standard 404 before body parsing or database access. Explicitly enabling the flag in any environment, including production, allows unauthenticated provisioning. Isolate the competition deployment and its synthetic data from real accounts. Disabling the flag and restarting prevents new requests but leaves existing accounts and issued tokens intact.

1. A strict Zod schema limits each category to 0–1,000 and rider capacity to 1–100. It checks coordinate ranges and rejects role overrides. Three zero counts return empty arrays immediately.
2. The service assigns random UUIDs before insertion. Each user has a unique UUID-based `@example.invalid` address and a fixed role. No password hashing is needed. Riders and restaurants receive separate profile UUIDs linked through `userId`. Rider workload starts at zero. Restaurants use a random bearing and a spherical offset of up to 495 metres, allowing for six-decimal storage. The calculation works at the poles and wraps longitude.
3. The existing JWT utility signs batches of up to 32 users before any transaction begins. Every subject is `User.id`. The response uses `User.id` for customers, `Rider.id` for riders and `Restaurant.id` for restaurants. The latter two match the profile fields in `/api/auth/me`.
4. The shared Prisma Client runs a single `$transaction` with at most three `createMany` operations, inserting users first and then each nonempty profile group. Any failed insert rolls back the entire batch, including uniqueness conflicts. The controller sends the prepared response only after commit, with `Cache-Control: no-store`. Unexpected failures use the generic error handler.

Repeated requests provision distinct identities, so retrying after a lost response can create another batch. The per-request limits do not bound aggregate traffic. Provisioning writes no rider locations or orders. Dispatch eligibility will require a fresh location ping through a future endpoint.

### Local actor provisioning measurement

One HTTP POST to the compiled production-mode server on Windows 11 with Node.js 22.18.0, Prisma 7.10.1 and the isolated Docker PostgreSQL 16 and Redis 7.4 services returned **HTTP 200 in 1,245.33 ms**. Timing covered the loopback request through parsing the JSON response. The request created 100 riders at capacity 2, 10 restaurants and 300 customers near (21.2514, 81.6296). Subsequent checks verified the stored relationships, all token subjects and a successful profile lookup per role. Cleanup targeted those identities only. This single measurement covers provisioning only. Dispatch performance and sustained throughput remain unmeasured.

## API documentation

The factory builds one OpenAPI 3.0.3 document per app from typed modules in `src/docs`. Shared schemas, health checks, authentication and orders are always documented. The same decision that mounts evaluation includes its tag, path and schemas. New modules can add paths and schemas to `openapi.ts`. These definitions compile with the application and require no runtime source scanning.

`/docs` serves Swagger UI and its assets locally. It loads `/openapi.json` and uses the same-origin server `/`. The profile and both order operations declare Bearer authentication. Authorization persistence and remote validation are disabled. Tests validate both flag states with Swagger Parser and check key contract fields against the expected API.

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

Unit prices use `numeric(9,2)`. Order totals and future payment amounts use `numeric(12,2)` in rupees. The order JSON parser checks the original numeric literal for lost precision. Zod rejects invalid prices before PostgreSQL can round them. Each line multiplies a Prisma Decimal price by an integer quantity from 1 to 999. Decimal addition produces the total. Totals exceeding 9,999,999,999.99 fail before any write. Zero is valid and leaves payment pending. The serializer converts stored amounts to JSON numbers only at the response boundary. Synthetic assessment prices come from the request. Production pricing would require an authoritative catalogue.

The application must normalize and validate email, enforce role and profile compatibility, authorize actors, validate lifecycle transitions and write status history in the same transaction. A foreign key verifies a user exists but cannot establish the user's role. Payment processing must verify the provider signature and replay window before recording the event and applying its effect in one transaction.

### Important indexes

- Orders support customer timelines and restaurant queues filtered by status. A partial index on ready time and ID narrows dispatch candidates to READY orders. Future selection must exclude already assigned orders.
- Offers support order history, rider inboxes by status and expiry, and a partial expiry scan for pending attempts. Expiration requires a status update. No index predicate depends on the current clock.
- Assignments use rider and completion time for active lookups. Unique order and offer indexes prevent duplicate confirmations.
- Order items, payment events and history support order lookups. History and payment indexes include creation time. Support logs index delay reason and time.
- Partial indexes cover due pending outbox events and expired processing leases. Event IDs provide deterministic tie breakers for scheduling.

## Planned transactions

These are design requirements for future services. The database enforces the row-level and uniqueness rules above. It does not execute these workflows.

### Replay and lifecycle

Future replay handling will define canonical hashing, compare the winning request after rollback and distinguish identical retries from changed payloads. Dedicated concurrent replay tests are pending.

Only PLACED is implemented. The planned lifecycle is PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED, with separate cancellation rules. Acceptance will require verified payment success for the stored amount. Dispatch must wait until READY.

### Outbox and dispatch recovery

1. When an order becomes READY, write its status, history and outbox event atomically.
2. Claim due pending rows or expired processing leases in a short transaction using row locks and `SKIP LOCKED`. Increment attempts and set a lease expiry. Commit before calling the queue.
3. Use the event UUID as the stable job identity across retries. Each legitimate redispatch creates a new event UUID for the same order. A worker must recheck durable state because a crash after publishing can deliver a job twice.
4. Complete the claim conditionally on its attempt and lease so a stale worker cannot overwrite a newer claim. Clear the lease, set the processing timestamp on success, or schedule a retry with backoff. Store only a short sanitized error code or summary. Mark exhausted retries FAILED for review.

### Reservation and acceptance

Use a consistent locking order for the order, rider and offer rows in all competing transactions. Recheck eligibility after locks are acquired.

1. Confirm that the order is still eligible and unassigned. Reserve capacity only if active plus reserved is below capacity. Increment the reservation counter and insert the pending offer together, using a 30-second window.
2. Accept only a pending offer owned by the authenticated rider before its deadline. Check the current database clock after locking, the reservation, rider availability, capacity and absence of another assignment. Mark the offer accepted, create the matching assignment and convert one reservation to one active slot atomically.
3. Expiry, rejection and cancellation must conditionally change a still-pending offer and release its reservation exactly once. Post-assignment cancellation or delivery must complete the assignment and release the active slot in the same transaction as the order change.
4. Two active deliveries can share one rider within capacity. Route compatibility and batching policy remain application decisions.

Counter checks protect the numeric bounds. They cannot reconcile counters with rows in other tables. The offer indexes alone permit one pending and one accepted row simultaneously. Future dispatch must check the assignment and order state before creating another offer. These guarantees require transactional services and later race tests.

## Migration and dependency decisions

The npm migration scripts select a verified local Compose database. SQL diffs are proposals for review. Preserve custom checks and partial indexes when changing the schema, and add new migration files for subsequent changes. Test fixtures use isolated local services and roll back their transactions. Deployment migrations and Neon credentials are outside this stage.

Prisma CLI, client and adapter are pinned together on 7.10.1. npm overrides under Prisma and its configuration package select patched 3.x versions of mysql2 and effect for the CLI dependency tree. Review these overrides on the next Prisma upgrade. The application uses PostgreSQL only.
