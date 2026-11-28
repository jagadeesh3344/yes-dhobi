-- CreateTable
CREATE TABLE "GarmentTag" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderItemId" TEXT,
    "tagId" TEXT NOT NULL,
    "serviceCode" TEXT NOT NULL,
    "serviceName" TEXT NOT NULL,
    "itemName" TEXT NOT NULL,
    "pieceNumber" INTEGER NOT NULL,
    "totalPieces" INTEGER NOT NULL,
    "rackSlot" TEXT,
    "isTagged" BOOLEAN NOT NULL DEFAULT false,
    "taggedAt" TIMESTAMP(3),
    "printedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GarmentTag_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GarmentTag_orderId_tagId_key" ON "GarmentTag"("orderId", "tagId");

-- CreateIndex
CREATE INDEX "GarmentTag_orderId_serviceCode_pieceNumber_idx" ON "GarmentTag"("orderId", "serviceCode", "pieceNumber");

-- AddForeignKey
ALTER TABLE "GarmentTag" ADD CONSTRAINT "GarmentTag_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
