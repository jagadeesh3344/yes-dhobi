-- A coupon that may only be redeemed when the customer pays upfront.
-- Defaults to false, so every existing coupon keeps working exactly as before.
ALTER TABLE "Promotion" ADD COLUMN "prepaidOnly" BOOLEAN NOT NULL DEFAULT false;
