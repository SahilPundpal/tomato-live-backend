# Tomato Live interview walkthrough

## A 20-minute demonstration

| Time      | Show                                                                      | What to say                                                                                        |
| --------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 0–2 min   | README, /docs, /ready                                                     | Explain the simulator contract and service boundaries.                                             |
| 2–5 min   | prisma/schema.prisma and the SQL migration                                | Trace one order to a customer, restaurant, offers and assignment. Find the partial unique indexes. |
| 5–8 min   | src/modules/orders and src/modules/payments                               | Replay the same placement, then explain the signed webhook and payment gate.                       |
| 8–12 min  | src/modules/dispatch and src/modules/riders/accept.ts                     | Follow READY to the queue. Compare the two transactions deciding an offer's fate.                  |
| 12–15 min | src/modules/tracking                                                      | Show the authenticated stream, a ping and the resulting ETA change.                                |
| 15–17 min | src/modules/support/support.ts                                            | Show tool selection, ownership checks, deterministic answers and the fallback label.               |
| 17–20 min | tests/infra/live.test.ts, tests/smoke/orders.mjs and scripts/simulate.mjs | Explain contention, persisted invariants, observed latency and bottlenecks.                        |

Prepare the dedicated services and build in advance. Run `npm run test:smoke` for an isolated demonstration. It uses temporary identities and removes its fixtures. Use the README PowerShell session if you want to keep a customer stream open manually.

## Questions and answers

1. **What happens from start to finish?** Express receives requests. PostgreSQL owns orders, payments, offers and assignments. Redis stores short-lived rider observations and BullMQ work. A worker offers READY orders in the background. The rider accepts by HTTP. The customer can track that assignment until delivery. See `src/server.ts` and `src/app.ts`.
2. **Why PostgreSQL?** A single transaction can change counters and insert related rows. Locks decide which request wins. Foreign keys and unique indexes still apply when two servers race. See `prisma/migrations`.
3. **Why Redis GEO?** Riders send frequent positions. GEOSEARCH quickly returns nearby candidates. A second sorted set tracks when Redis received each ping. See `src/modules/riders/rider.location.ts`.
4. **Why BullMQ?** Queue workers can retry failures and delay work. Restaurants do not have to wait for a rider search. PostgreSQL keeps a record of what should be queued. See `src/modules/dispatch/queue.ts`.
5. **Why Prisma?** Generated types check ordinary reads and writes. The transaction client keeps a set of changes together. Parameterized SQL gives direct control over PostgreSQL locks and time where needed.
6. **How do tokens work?** Login checks an Argon2id password hash. The server signs a short-lived identity containing a subject and role. `src/utils/jwt.ts` verifies the signature, issuer, audience, expiration and claims. The database confirms the current account.
7. **What does a role allow?** `requireRole.ts` checks the operation. The service then limits which row is visible. Two customers have the same role but cannot read each other's orders.
8. **How does placement handle retries?** The customer supplies an idempotency key. A unique customer/key record links a normalized request fingerprint to its order. Matching retries return the original order. Different input gets 409. See `order.service.ts` and `order.fingerprint.ts`.
9. **How do statuses work?** `order.transitions.ts` defines allowed steps. `order.status.ts` locks the order, checks payment, actor and assignment, and records history. Acceptance of a rider offer leaves the food READY.
10. **Why sign the raw webhook?** Whitespace and number formatting affect the signed bytes. The webhook checks the timestamp and exact body before parsing. Rebuilding JSON could change the signature.
11. **How is replay prevented?** The timestamp tolerance bounds old requests. The unique payment event ID and locked order protect against repeats inside that window. Payment and event history commit together.
12. **What is the transactional outbox?** The READY transaction inserts a durable event. `relay.ts` claims a small batch, releases database locks and publishes. A failed acknowledgement can cause replay. The worker rechecks state.
13. **What prevents double assignment?** `accept.ts` locks the order before deciding. A second request sees a processed offer. A unique assignment order ID also prevents a second insert.
14. **What prevents overloading a rider?** `offers.ts` locks the rider and conditionally reserves a free slot. Acceptance converts one reservation into one active delivery. Expiry releases a reservation. Delivery releases an active slot. A database constraint checks the sum.
15. **What if the rider clicks late?** PostgreSQL checks its clock after the locks are acquired. At the deadline or later the update cannot win and the API returns 409.
16. **What if expiry happens simultaneously?** Both transactions take the order, offer and rider locks in the same order. Only a PENDING row can change. If acceptance wins, the timer sees ACCEPTED. If expiry wins, the old offer cannot be accepted.
17. **What if a worker crashes?** An uncommitted transaction rolls back. An already committed reservation has an expiry timestamp. A later sweep finds overdue rows, and an expired relay lease can be reclaimed. See `reconcile.ts`.
18. **What if Redis fails?** Readiness reports the dependency problem. The database retains pending intent. Position writes can fail and estimates become unavailable. Reconciliation restores missing work when Redis returns. Riders must refresh lost positions.
19. **How do location writes scale?** The request verifies the current account and uses a Redis script to update location and heartbeat together. PostgreSQL stores no GPS history. Staggered clients reduce bursts. Monitor Redis latency and database pool waits.
20. **How does SSE work?** A customer opens an authenticated GET. `tracking/stream.ts` sends a snapshot and keeps the connection open. A Redis notification triggers a fresh read. The application shares reads between clients and repairs missed notifications periodically.
21. **Why choose SSE over WebSockets?** The customer only needs server-to-client updates. Rider commands are already ordinary HTTP requests. SSE supports named events and reconnects over HTTP. A browser client using Bearer authentication should use streaming fetch.
22. **How is ETA estimated?** `tracking/facts.ts` uses Haversine distances. Before pickup it adds two legs and handling time. After pickup only the destination remains. A road factor and assumed speed convert distance into minutes. Without a current observation the estimate is unavailable.
23. **What does Groq do?** The provider chooses one or more allowed functions from a restricted intent vocabulary. The backend parses the tool calls, checks the empty arguments and runs them for the order already authorized by the customer. See `support/support.ts`.
24. **How are hallucinations limited?** Free-form model claims never enter the answer. Backend templates render actual tool results. A missing key or invalid call selects the local fallback. Inspect `source` in the response.
25. **What does a delay mean?** The service compares timestamps, offer state, presence and ETA to documented thresholds. A missing heartbeat is evidence of silence. It cannot establish traffic conditions or a restaurant's internal problem.
26. **Which indexes matter?** Unique keys protect payment IDs, placements and assignments. Partial indexes restrict pending and accepted offers. READY, pending expiry, due publication and lease expiry indexes support recovery. Customer and restaurant indexes support scoped order reads.
27. **What about 50,000 orders per day?** That averages about 0.58 orders/s. Peaks, pings, polling and open streams matter more for sizing. Run sustained peak tests, size database pools across replicas and monitor time from READY to first offer.
28. **How do the race tests work?** `tests/infra/transaction-race.ts` holds real transactions at a barrier. `live.test.ts` races independent application instances, forces a wait across the deadline and injects an assignment failure. Check final rows and counters as well as response codes.
29. **How should I explain the load results?** Point to the README table. Distinguish the submission window from the drain period. Compare HTTP latency with database offer timestamps. Report conflicts even if later attempts succeeded. Show the count of persisted assignments and remaining reservations.
30. **What would you improve?** Instrument transaction wait times, compare multi-instance capacity, replace frequent offer polling with an optional notification channel, calibrate the ETA against measured trips and test provider failures with a production-like key budget.
