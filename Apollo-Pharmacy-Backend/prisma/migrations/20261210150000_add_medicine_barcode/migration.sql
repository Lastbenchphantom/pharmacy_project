ALTER TABLE "Medicine" ADD COLUMN IF NOT EXISTS "barcode" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "Medicine_barcode_key" ON "Medicine"("barcode");
