-- AlterTable
ALTER TABLE "PlatformSettings" ALTER COLUMN "deliveryFee" SET DEFAULT 120;

-- Update existing platform settings row from 60 to 120
UPDATE "PlatformSettings" SET "deliveryFee" = 120 WHERE "id" = 1 AND "deliveryFee" = 60;
