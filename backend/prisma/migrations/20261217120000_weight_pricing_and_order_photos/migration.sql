-- CreateTable
CREATE TABLE "SubCategory" (
    "id" SERIAL NOT NULL,
    "serviceCategoryId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubCategory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SubCategory_serviceCategoryId_sortOrder_idx" ON "SubCategory"("serviceCategoryId", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "SubCategory_serviceCategoryId_name_key" ON "SubCategory"("serviceCategoryId", "name");

-- AddForeignKey
ALTER TABLE "SubCategory" ADD CONSTRAINT "SubCategory_serviceCategoryId_fkey" FOREIGN KEY ("serviceCategoryId") REFERENCES "ServiceCategory"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "CatalogItem"
  ALTER COLUMN "price" SET DEFAULT 0,
  ADD COLUMN "subCategoryId" INTEGER,
  ADD COLUMN "approxWeightGrams" INTEGER;

-- CreateIndex
CREATE INDEX "CatalogItem_subCategoryId_idx" ON "CatalogItem"("subCategoryId");

-- AddForeignKey
ALTER TABLE "CatalogItem" ADD CONSTRAINT "CatalogItem_subCategoryId_fkey" FOREIGN KEY ("subCategoryId") REFERENCES "SubCategory"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "Order"
  ADD COLUMN "estimatedTotal" DECIMAL(12,2),
  ADD COLUMN "weightConfirmedAt" TIMESTAMP(3),
  ADD COLUMN "pickupPhotos" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "categoryWeights" JSONB,
  ADD COLUMN "vendorVerificationStatus" TEXT NOT NULL DEFAULT 'PENDING',
  ADD COLUMN "vendorVerifiedAt" TIMESTAMP(3),
  ADD COLUMN "vendorVerifiedNote" TEXT;

-- AlterTable
ALTER TABLE "OrderItem"
  ADD COLUMN "serviceCategoryId" INTEGER;

-- Backfill OrderItem.serviceCategoryId from CatalogItem
UPDATE "OrderItem" oi
SET "serviceCategoryId" = ci."serviceCategoryId"
FROM "CatalogItem" ci
WHERE oi."catalogItemId" = ci."id" AND oi."serviceCategoryId" IS NULL;

-- Backfill SubCategory from existing CatalogItem.subCategory values
INSERT INTO "SubCategory" ("serviceCategoryId", "name", "sortOrder", "isActive", "updatedAt")
SELECT DISTINCT
  ci."serviceCategoryId",
  TRIM(ci."subCategory"),
  0,
  true,
  NOW()
FROM "CatalogItem" ci
WHERE ci."subCategory" IS NOT NULL AND TRIM(ci."subCategory") <> ''
ON CONFLICT ("serviceCategoryId", "name") DO NOTHING;

UPDATE "CatalogItem" ci
SET "subCategoryId" = sc."id"
FROM "SubCategory" sc
WHERE ci."serviceCategoryId" = sc."serviceCategoryId"
  AND TRIM(ci."subCategory") = sc."name"
  AND ci."subCategoryId" IS NULL;

-- Switch Wash & Fold (₹100/kg) and Wash & Iron (₹130/kg) to weight-based pricing
UPDATE "ServiceCategory" SET "rateUnit" = 'KG', "basePrice" = 100, "updatedAt" = NOW() WHERE "code" = 'wash_fold';
UPDATE "ServiceCategory" SET "rateUnit" = 'KG', "basePrice" = 130, "updatedAt" = NOW() WHERE "code" = 'wash_iron';

-- Remove per-piece prices from KG category items and assign realistic approx weights (grams)
UPDATE "CatalogItem" ci
SET "price" = 0,
    "approxWeightGrams" = COALESCE(ci."approxWeightGrams", CASE ci."code"
      WHEN 'wf_1' THEN 250
      WHEN 'wf_2' THEN 200
      WHEN 'wf_3' THEN 560
      WHEN 'wf_4' THEN 500
      WHEN 'wf_5' THEN 700
      WHEN 'wf_6' THEN 400
      WHEN 'wf_7' THEN 300
      WHEN 'wf_8' THEN 250
      WHEN 'wi_1' THEN 250
      WHEN 'wi_2' THEN 200
      WHEN 'wi_3' THEN 450
      WHEN 'wi_4' THEN 500
      WHEN 'wi_5' THEN 950
      ELSE 350
    END),
    "updatedAt" = NOW()
FROM "ServiceCategory" sc
WHERE ci."serviceCategoryId" = sc."id" AND sc."code" IN ('wash_fold', 'wash_iron');

-- Remove legacy 0-item duplicate categories (keep exact 6 core categories: 2 Per-KG + 4 Per-Piece)
DELETE FROM "ServiceCategory" sc
WHERE sc."code" IN ('dry_iron', 'stain_removal', 'wet_cleaning')
  AND NOT EXISTS (SELECT 1 FROM "CatalogItem" ci WHERE ci."serviceCategoryId" = sc."id")
  AND NOT EXISTS (SELECT 1 FROM "OrderItem" oi WHERE oi."serviceCategoryId" = sc."id");

UPDATE "ServiceCategory"
SET "isActive" = false, "updatedAt" = NOW()
WHERE "code" IN ('dry_iron', 'stain_removal', 'wet_cleaning');
