-- AlterTable
ALTER TABLE "PlatformSettings" ALTER COLUMN "taxPercent" SET DEFAULT 18;

-- Update existing platform settings row from 0 to 18
UPDATE "PlatformSettings" SET "taxPercent" = 18 WHERE "id" = 1 AND "taxPercent" = 0;
