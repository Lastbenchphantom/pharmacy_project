CREATE TABLE IF NOT EXISTS "Customer" (
  "id" TEXT NOT NULL, "name" TEXT NOT NULL, "phone" TEXT, "email" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Customer_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "Customer_phone_key" ON "Customer"("phone");
CREATE INDEX IF NOT EXISTS "Customer_name_idx" ON "Customer"("name");

CREATE TABLE IF NOT EXISTS "Sale" (
  "id" TEXT NOT NULL, "invoiceNumber" TEXT NOT NULL, "customerId" TEXT,
  "customerName" TEXT NOT NULL, "customerPhone" TEXT,
  "subtotal" DOUBLE PRECISION NOT NULL, "discount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "tax" DOUBLE PRECISION NOT NULL DEFAULT 0, "total" DOUBLE PRECISION NOT NULL,
  "paymentMethod" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "soldBy" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Sale_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Sale_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "Sale_invoiceNumber_key" ON "Sale"("invoiceNumber");
CREATE INDEX IF NOT EXISTS "Sale_createdAt_idx" ON "Sale"("createdAt");
CREATE INDEX IF NOT EXISTS "Sale_customerId_createdAt_idx" ON "Sale"("customerId", "createdAt");
CREATE INDEX IF NOT EXISTS "Sale_status_createdAt_idx" ON "Sale"("status", "createdAt");

CREATE TABLE IF NOT EXISTS "SaleItem" (
  "id" TEXT NOT NULL, "saleId" TEXT NOT NULL, "medicineId" TEXT NOT NULL,
  "batchId" TEXT, "medicineName" TEXT NOT NULL, "strength" TEXT, "dosageForm" TEXT,
  "batchNumber" TEXT, "expiryDate" TEXT, "quantity" INTEGER NOT NULL,
  "unitPrice" DOUBLE PRECISION NOT NULL, "lineTotal" DOUBLE PRECISION NOT NULL,
  CONSTRAINT "SaleItem_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SaleItem_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "SaleItem_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "SaleItem_saleId_idx" ON "SaleItem"("saleId");
CREATE INDEX IF NOT EXISTS "SaleItem_medicineId_idx" ON "SaleItem"("medicineId");
CREATE INDEX IF NOT EXISTS "SaleItem_batchId_idx" ON "SaleItem"("batchId");
