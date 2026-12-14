-- Manual payment mode (bank transfer + proof verified by an admin), per-order chat,
-- and store contact/payment settings edited from admin settings.
-- CreateEnum
CREATE TYPE "MessageSender" AS ENUM ('BUYER', 'ADMIN');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "payment_due_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "instructions" JSONB,
ADD COLUMN     "proof_note" TEXT,
ADD COLUMN     "proof_submitted_at" TIMESTAMP(3),
ADD COLUMN     "proof_url" TEXT,
ADD COLUMN     "review_note" TEXT;

-- CreateTable
CREATE TABLE "store_settings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "whatsapp" VARCHAR(30),
    "contact_email" VARCHAR(255),
    "notify_email" VARCHAR(255),
    "transfer_accounts" JSONB NOT NULL DEFAULT '[]',
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "store_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_messages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "sender" "MessageSender" NOT NULL,
    "body" TEXT NOT NULL,
    "attachment_url" TEXT,
    "actor" VARCHAR(255),
    "read_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "order_messages_order_id_created_at_idx" ON "order_messages"("order_id", "created_at");

-- AddForeignKey
ALTER TABLE "order_messages" ADD CONSTRAINT "order_messages_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

