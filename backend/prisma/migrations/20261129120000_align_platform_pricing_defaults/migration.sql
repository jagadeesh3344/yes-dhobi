-- Bring the PlatformSettings column defaults in line with schema.prisma.
--
-- The initial migration created these columns with DEFAULT 49 and DEFAULT 120.
-- schema.prisma was later changed to @default(60) and @default(299) (commit
-- 9b5de43) without a migration, so the schema and the database have disagreed
-- ever since. `prisma migrate diff` reports the drift, and `prisma migrate dev`
-- would generate this migration on its own - against production, that is a
-- surprise pricing change nobody asked for.
--
-- This only changes the DEFAULT for newly created rows. It deliberately does
-- NOT touch the existing settings row: what the platform currently charges is
-- a business decision, not something a deploy should rewrite.
ALTER TABLE "PlatformSettings" ALTER COLUMN "deliveryFee" SET DEFAULT 120;
ALTER TABLE "PlatformSettings" ALTER COLUMN "minOrderForFreePickup" SET DEFAULT 299;
