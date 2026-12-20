-- CreateEnum
CREATE TYPE "ShippingRateMode" AS ENUM ('PER_KG', 'PER_ITEM');

-- AlterTable: existing zones keep charging by weight
ALTER TABLE "shipping_zones" ADD COLUMN "rate_mode" "ShippingRateMode" NOT NULL DEFAULT 'PER_KG';
