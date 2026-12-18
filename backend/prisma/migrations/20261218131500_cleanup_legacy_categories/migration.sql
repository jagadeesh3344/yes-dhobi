-- Clean up legacy extra categories (Dry Iron, Stain Removal, Wet Cleaning) safely so only the 6 core categories remain active.

DELETE FROM "VendorService" vs
USING "ServiceCategory" sc
WHERE vs."serviceCategoryId" = sc."id"
  AND sc."code" IN ('dry_iron', 'stain_removal', 'wet_cleaning');

DELETE FROM "SubCategory" sub
USING "ServiceCategory" sc
WHERE sub."serviceCategoryId" = sc."id"
  AND sc."code" IN ('dry_iron', 'stain_removal', 'wet_cleaning');

DELETE FROM "CatalogItem" ci
USING "ServiceCategory" sc
WHERE ci."serviceCategoryId" = sc."id"
  AND sc."code" IN ('dry_iron', 'stain_removal', 'wet_cleaning')
  AND NOT EXISTS (SELECT 1 FROM "OrderItem" oi WHERE oi."catalogItemId" = ci."id");

UPDATE "CatalogItem" ci
SET "isActive" = false, "updatedAt" = NOW()
FROM "ServiceCategory" sc
WHERE ci."serviceCategoryId" = sc."id"
  AND sc."code" IN ('dry_iron', 'stain_removal', 'wet_cleaning');

DELETE FROM "ServiceCategory" sc
WHERE sc."code" IN ('dry_iron', 'stain_removal', 'wet_cleaning')
  AND NOT EXISTS (SELECT 1 FROM "CatalogItem" ci WHERE ci."serviceCategoryId" = sc."id")
  AND NOT EXISTS (SELECT 1 FROM "OrderItem" oi WHERE oi."serviceCategoryId" = sc."id");

UPDATE "ServiceCategory"
SET "isActive" = false, "updatedAt" = NOW()
WHERE "code" IN ('dry_iron', 'stain_removal', 'wet_cleaning');
