CREATE TABLE IF NOT EXISTS "Supplier" (
  "id" TEXT NOT NULL, "name" TEXT NOT NULL, "contactName" TEXT, "phone" TEXT,
  "email" TEXT, "address" TEXT, "notes" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Supplier_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "Supplier_name_key" ON "Supplier"("name");
CREATE INDEX IF NOT EXISTS "Supplier_name_idx" ON "Supplier"("name");
CREATE INDEX IF NOT EXISTS "Supplier_phone_idx" ON "Supplier"("phone");
CREATE INDEX IF NOT EXISTS "Supplier_isActive_idx" ON "Supplier"("isActive");

ALTER TABLE "StockReceipt" ADD COLUMN IF NOT EXISTS "supplierId" TEXT;
CREATE INDEX IF NOT EXISTS "StockReceipt_supplierId_idx" ON "StockReceipt"("supplierId");
ALTER TABLE "StockReceipt" DROP CONSTRAINT IF EXISTS "StockReceipt_supplierId_fkey";
ALTER TABLE "StockReceipt" ADD CONSTRAINT "StockReceipt_supplierId_fkey"
  FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "PurchaseOrder" (
  "id" TEXT NOT NULL, "orderNumber" TEXT NOT NULL, "supplierId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'DRAFT', "expectedDate" TIMESTAMP(3),
  "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0, "notes" TEXT, "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "orderedAt" TIMESTAMP(3), "receivedAt" TIMESTAMP(3),
  CONSTRAINT "PurchaseOrder_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PurchaseOrder_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "PurchaseOrder_orderNumber_key" ON "PurchaseOrder"("orderNumber");
CREATE INDEX IF NOT EXISTS "PurchaseOrder_supplierId_createdAt_idx" ON "PurchaseOrder"("supplierId", "createdAt");
CREATE INDEX IF NOT EXISTS "PurchaseOrder_status_createdAt_idx" ON "PurchaseOrder"("status", "createdAt");

CREATE TABLE IF NOT EXISTS "PurchaseOrderItem" (
  "id" TEXT NOT NULL, "purchaseOrderId" TEXT NOT NULL, "medicineId" TEXT NOT NULL,
  "medicineName" TEXT NOT NULL, "strength" TEXT, "dosageForm" TEXT,
  "orderedQty" INTEGER NOT NULL, "receivedQty" INTEGER NOT NULL DEFAULT 0,
  "unitCost" DOUBLE PRECISION NOT NULL, "sellingPrice" DOUBLE PRECISION,
  "lineTotal" DOUBLE PRECISION NOT NULL,
  CONSTRAINT "PurchaseOrderItem_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PurchaseOrderItem_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PurchaseOrderItem_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "PurchaseOrderItem_purchaseOrderId_idx" ON "PurchaseOrderItem"("purchaseOrderId");
CREATE INDEX IF NOT EXISTS "PurchaseOrderItem_medicineId_idx" ON "PurchaseOrderItem"("medicineId");

CREATE TABLE IF NOT EXISTS "PurchaseOrderReceipt" (
  "id" TEXT NOT NULL, "purchaseOrderId" TEXT NOT NULL, "receivedBy" TEXT NOT NULL,
  "notes" TEXT, "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PurchaseOrderReceipt_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PurchaseOrderReceipt_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "PurchaseOrderReceipt_purchaseOrderId_receivedAt_idx" ON "PurchaseOrderReceipt"("purchaseOrderId", "receivedAt");

CREATE TABLE IF NOT EXISTS "PurchaseOrderReceiptItem" (
  "id" TEXT NOT NULL, "receiptId" TEXT NOT NULL, "purchaseOrderItemId" TEXT NOT NULL,
  "batchId" TEXT, "batchNumber" TEXT, "expiryDate" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL, "unitCost" DOUBLE PRECISION NOT NULL,
  CONSTRAINT "PurchaseOrderReceiptItem_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PurchaseOrderReceiptItem_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "PurchaseOrderReceipt"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PurchaseOrderReceiptItem_purchaseOrderItemId_fkey" FOREIGN KEY ("purchaseOrderItemId") REFERENCES "PurchaseOrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "PurchaseOrderReceiptItem_receiptId_idx" ON "PurchaseOrderReceiptItem"("receiptId");
CREATE INDEX IF NOT EXISTS "PurchaseOrderReceiptItem_purchaseOrderItemId_idx" ON "PurchaseOrderReceiptItem"("purchaseOrderItemId");
CREATE INDEX IF NOT EXISTS "PurchaseOrderReceiptItem_batchId_idx" ON "PurchaseOrderReceiptItem"("batchId");
