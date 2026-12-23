BEGIN;

-- CreateEnum
CREATE TYPE "Role" AS ENUM ('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'PAID', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "RiderOfferStatus" AS ENUM ('PENDING', 'ACCEPTED', 'EXPIRED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'PROCESSED', 'FAILED');

-- CreateEnum
CREATE TYPE "SupportIntent" AS ENUM ('ORDER_LOCATION', 'ORDER_DELAY', 'OTHER');

-- CreateEnum
CREATE TYPE "DelayReason" AS ENUM ('RESTAURANT_DELAY', 'NO_RIDER_AVAILABLE', 'RIDER_OFFLINE', 'DISPATCH_DELAY', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "ResponseSource" AS ENUM ('AI', 'FALLBACK');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" TEXT NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "password_hash" TEXT,
    "role" "Role" NOT NULL DEFAULT 'CUSTOMER',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "restaurants" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "latitude" DECIMAL(9,6) NOT NULL,
    "longitude" DECIMAL(9,6) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "restaurants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "riders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "capacity" INTEGER NOT NULL DEFAULT 2,
    "active_order_count" INTEGER NOT NULL DEFAULT 0,
    "reserved_offer_count" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "riders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "restaurant_id" UUID NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'PLACED',
    "payment_status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "total" DECIMAL(12,2) NOT NULL,
    "delivery_latitude" DECIMAL(9,6) NOT NULL,
    "delivery_longitude" DECIMAL(9,6) NOT NULL,
    "delivery_address" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paid_at" TIMESTAMPTZ(3),
    "accepted_at" TIMESTAMPTZ(3),
    "ready_at" TIMESTAMPTZ(3),
    "picked_up_at" TIMESTAMPTZ(3),
    "delivered_at" TIMESTAMPTZ(3),
    "cancelled_at" TIMESTAMPTZ(3),
    "cancellation_reason" TEXT,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price" DECIMAL(9,2) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "provider_event_id" TEXT NOT NULL,
    "order_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "processed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rider_offers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "rider_id" UUID NOT NULL,
    "status" "RiderOfferStatus" NOT NULL DEFAULT 'PENDING',
    "offered_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "responded_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rider_offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assignments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "rider_id" UUID NOT NULL,
    "offer_id" UUID NOT NULL,
    "assigned_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),

    CONSTRAINT "assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_status_history" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "from_status" "OrderStatus",
    "to_status" "OrderStatus" NOT NULL,
    "changed_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_records" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "key" VARCHAR(128) NOT NULL,
    "request_hash" VARCHAR(64) NOT NULL,
    "order_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dispatch_outbox" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "event_type" VARCHAR(64) NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "available_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease_expires_at" TIMESTAMPTZ(3),
    "processed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" VARCHAR(256),

    CONSTRAINT "dispatch_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_logs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "intent" "SupportIntent" NOT NULL,
    "delay_reason" "DelayReason",
    "response_source" "ResponseSource" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "restaurants_user_id_key" ON "restaurants"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "riders_user_id_key" ON "riders"("user_id");

-- CreateIndex
CREATE INDEX "orders_customer_id_created_at_idx" ON "orders"("customer_id", "created_at");

-- CreateIndex
CREATE INDEX "orders_restaurant_id_status_created_at_idx" ON "orders"("restaurant_id", "status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "orders_id_customer_id_key" ON "orders"("id", "customer_id");

-- CreateIndex
CREATE INDEX "order_items_order_id_idx" ON "order_items"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_events_provider_event_id_key" ON "payment_events"("provider_event_id");

-- CreateIndex
CREATE INDEX "payment_events_order_id_created_at_idx" ON "payment_events"("order_id", "created_at");

-- CreateIndex
CREATE INDEX "rider_offers_order_id_offered_at_idx" ON "rider_offers"("order_id", "offered_at");

-- CreateIndex
CREATE INDEX "rider_offers_rider_id_status_expires_at_idx" ON "rider_offers"("rider_id", "status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "rider_offers_id_order_id_rider_id_key" ON "rider_offers"("id", "order_id", "rider_id");

-- CreateIndex
CREATE UNIQUE INDEX "assignments_order_id_key" ON "assignments"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "assignments_offer_id_key" ON "assignments"("offer_id");

-- CreateIndex
CREATE INDEX "assignments_rider_id_completed_at_idx" ON "assignments"("rider_id", "completed_at");

-- CreateIndex
CREATE INDEX "order_status_history_order_id_created_at_idx" ON "order_status_history"("order_id", "created_at");

-- CreateIndex
CREATE INDEX "idempotency_records_order_id_idx" ON "idempotency_records"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_records_customer_id_key_key" ON "idempotency_records"("customer_id", "key");

-- CreateIndex
CREATE INDEX "dispatch_outbox_order_id_idx" ON "dispatch_outbox"("order_id");

-- CreateIndex
CREATE INDEX "support_logs_order_id_idx" ON "support_logs"("order_id");

-- CreateIndex
CREATE INDEX "support_logs_delay_reason_created_at_idx" ON "support_logs"("delay_reason", "created_at");

-- AddForeignKey
ALTER TABLE "restaurants" ADD CONSTRAINT "restaurants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "riders" ADD CONSTRAINT "riders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_restaurant_id_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "restaurants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_events" ADD CONSTRAINT "payment_events_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rider_offers" ADD CONSTRAINT "rider_offers_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rider_offers" ADD CONSTRAINT "rider_offers_rider_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "riders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_rider_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "riders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_offer_id_order_id_rider_id_fkey" FOREIGN KEY ("offer_id", "order_id", "rider_id") REFERENCES "rider_offers"("id", "order_id", "rider_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_status_history" ADD CONSTRAINT "order_status_history_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_status_history" ADD CONSTRAINT "order_status_history_changed_by_user_id_fkey" FOREIGN KEY ("changed_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "idempotency_records" ADD CONSTRAINT "idempotency_records_order_id_customer_id_fkey" FOREIGN KEY ("order_id", "customer_id") REFERENCES "orders"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "dispatch_outbox" ADD CONSTRAINT "dispatch_outbox_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_logs" ADD CONSTRAINT "support_logs_order_id_customer_id_fkey" FOREIGN KEY ("order_id", "customer_id") REFERENCES "orders"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- PostgreSQL invariants beyond the Prisma datamodel. Preserve them in later diffs.
ALTER TABLE users
    ADD CONSTRAINT users_normalized_email CHECK (email <> '' AND email = lower(btrim(email)));

ALTER TABLE restaurants
    ADD CONSTRAINT restaurants_latitude_range CHECK (latitude BETWEEN -90 AND 90),
    ADD CONSTRAINT restaurants_longitude_range CHECK (longitude BETWEEN -180 AND 180);

ALTER TABLE riders
    ADD CONSTRAINT riders_capacity_positive CHECK (capacity > 0),
    ADD CONSTRAINT riders_active_nonnegative CHECK (active_order_count >= 0),
    ADD CONSTRAINT riders_reserved_nonnegative CHECK (reserved_offer_count >= 0),
    ADD CONSTRAINT riders_workload_limit CHECK (active_order_count::bigint + reserved_offer_count <= capacity);

-- PostgreSQL numeric NaN compares greater than finite values.
ALTER TABLE orders
    ADD CONSTRAINT orders_latitude_range CHECK (delivery_latitude BETWEEN -90 AND 90),
    ADD CONSTRAINT orders_longitude_range CHECK (delivery_longitude BETWEEN -180 AND 180),
    ADD CONSTRAINT orders_total_nonnegative CHECK (total >= 0 AND total <> 'NaN');

ALTER TABLE order_items
    ADD CONSTRAINT order_items_quantity_range CHECK (quantity BETWEEN 1 AND 999),
    ADD CONSTRAINT order_items_price_nonnegative CHECK (unit_price >= 0 AND unit_price <> 'NaN');

ALTER TABLE payment_events
    ADD CONSTRAINT payment_events_amount_nonnegative CHECK (amount >= 0 AND amount <> 'NaN');

ALTER TABLE rider_offers
    ADD CONSTRAINT rider_offers_expiry_after_offer CHECK (expires_at > offered_at);

ALTER TABLE dispatch_outbox
    ADD CONSTRAINT outbox_attempts_nonnegative CHECK (attempts >= 0),
    ADD CONSTRAINT outbox_processing_lease CHECK ((status = 'PROCESSING') = (lease_expires_at IS NOT NULL));

-- Time passes without changing index membership. Expiration must update status.
CREATE UNIQUE INDEX rider_offers_one_pending ON rider_offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX rider_offers_one_accepted ON rider_offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX rider_offers_pending_expiry ON rider_offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX orders_ready_dispatch ON orders (ready_at, id) WHERE status = 'READY';
CREATE INDEX outbox_pending_available ON dispatch_outbox (available_at, id) WHERE status = 'PENDING';
CREATE INDEX outbox_processing_expiry ON dispatch_outbox (lease_expires_at, id) WHERE status = 'PROCESSING';

COMMIT;
