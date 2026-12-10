require('dotenv').config();

const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const cors = require('cors');
const nodemailer = require('nodemailer');
const webpush = require('web-push');
const { Prisma, PrismaClient } = require('@prisma/client');
const { calculateSaleTotals } = require('../salesMath');

const app = express();
const DEFAULT_MEDICINE_API_URL = 'https://huggingface.co/datasets/Mahadih534/all-Bangladeshi-medicines/raw/main/medicine.csv';
const serializeDatabaseValue = (value) => JSON.parse(JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? Number(item) : item));

// Reuse one Prisma client during local reloads and warm serverless invocations.
const prisma = globalThis.__pharmacyPrisma || new PrismaClient();
if (process.env.NODE_ENV !== 'production') {
	globalThis.__pharmacyPrisma = prisma;
}

/** Create missing stock/receipt tables when migrations were not applied on the remote DB. */
let stockSchemaPromise = null;
let medicineSearchIndexesPromise = null;

const DOSAGE_FORMS = Object.freeze([
	'Tablet', 'Capsule', 'Syrup', 'Suspension', 'Injection', 'Saline',
	'Cream', 'Ointment', 'Drops', 'Inhaler', 'Powder', 'Sachet', 'Other',
]);

const normalizeDosageForm = (value) => {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	const found = DOSAGE_FORMS.find((form) => form.toLowerCase() === trimmed.toLowerCase());
	return found || null;
};

const ensureMedicineSearchIndexes = async () => {
	if (!medicineSearchIndexesPromise) {
		medicineSearchIndexesPromise = (async () => {
			// Skip index DDL when the redesign indexes already exist (avoids multi-second remote round-trips).
			const existing = await prisma.$queryRawUnsafe(`
				SELECT indexname FROM pg_indexes
				WHERE tablename = 'Medicine' AND indexname IN (
					'Medicine_isActive_idx', 'Medicine_brandName_trgm_idx', 'Medicine_dosageForm_idx'
				)
			`).catch(() => []);
			const names = new Set((existing || []).map((row) => row.indexname));
			if (names.has('Medicine_isActive_idx') && names.has('Medicine_brandName_trgm_idx') && names.has('Medicine_dosageForm_idx')) {
				return;
			}

			await prisma.$executeRawUnsafe(`CREATE EXTENSION IF NOT EXISTS pg_trgm`).catch(() => {});
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Medicine_availableQty_idx" ON "Medicine"("availableQty")`).catch(() => {});
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Medicine_strength_idx" ON "Medicine"("strength")`).catch(() => {});
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Medicine_manufacturer_idx" ON "Medicine"("manufacturer")`).catch(() => {});
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Medicine_dosageForm_idx" ON "Medicine"("dosageForm")`).catch(() => {});
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Medicine_isActive_idx" ON "Medicine"("isActive")`).catch(() => {});
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Medicine_brandName_trgm_idx" ON "Medicine" USING gin ("brandName" gin_trgm_ops)`).catch(() => {});
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Medicine_genericName_trgm_idx" ON "Medicine" USING gin ("genericName" gin_trgm_ops)`).catch(() => {});
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Medicine_manufacturer_trgm_idx" ON "Medicine" USING gin ("manufacturer" gin_trgm_ops)`).catch(() => {});
		})().catch((error) => {
			medicineSearchIndexesPromise = null;
			throw error;
		});
	}
	return medicineSearchIndexesPromise;
};

/** Additive inventory redesign columns (safe on every cold start). */
let inventoryRedesignPromise = null;
const ensureInventoryRedesignColumns = async () => {
	if (inventoryRedesignPromise) return inventoryRedesignPromise;
	inventoryRedesignPromise = (async () => {
		// One information_schema round-trip instead of five LIMIT 0 probes (~3s saved on remote DB).
		try {
			const cols = await prisma.$queryRawUnsafe(`
				SELECT table_name, column_name, is_nullable
				FROM information_schema.columns
				WHERE table_schema = 'public'
					AND (
						(table_name = 'Medicine' AND column_name IN ('dosageForm', 'isActive', 'description', 'barcode'))
						OR (table_name = 'StockBatch' AND column_name IN ('purchasePrice', 'sellingPrice'))
						OR (table_name = 'StockReceipt' AND column_name IN ('supplierName', 'total'))
						OR (table_name = 'StockReceiptItem' AND column_name IN ('manufacturer', 'medicineName'))
						OR (table_name = 'StockTransaction' AND column_name = 'batchId')
					)
			`);
			const key = (table, column) => `${table}.${column}`;
			const present = new Set((cols || []).map((row) => key(row.table_name, row.column_name)));
			const medicineNameNullable = (cols || []).some((row) => (
				row.table_name === 'StockReceiptItem'
				&& row.column_name === 'medicineName'
				&& row.is_nullable === 'YES'
			));
			const required = [
				'Medicine.dosageForm', 'Medicine.isActive', 'Medicine.description', 'Medicine.barcode',
				'StockBatch.purchasePrice', 'StockBatch.sellingPrice',
				'StockReceipt.supplierName', 'StockReceipt.total',
				'StockReceiptItem.manufacturer', 'StockReceiptItem.medicineName',
				'StockTransaction.batchId',
			];
			if (required.every((name) => present.has(name)) && medicineNameNullable) return;
		} catch {
			// Fall through to additive DDL.
		}

		await prisma.$executeRawUnsafe(`ALTER TABLE "Medicine" ADD COLUMN IF NOT EXISTS "dosageForm" TEXT NOT NULL DEFAULT 'Other'`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "Medicine" ADD COLUMN IF NOT EXISTS "description" TEXT`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "Medicine" ADD COLUMN IF NOT EXISTS "barcode" TEXT`).catch(() => {});
		await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Medicine_barcode_key" ON "Medicine"("barcode")`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "Medicine" ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockBatch" ADD COLUMN IF NOT EXISTS "purchasePrice" DOUBLE PRECISION`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockBatch" ADD COLUMN IF NOT EXISTS "sellingPrice" DOUBLE PRECISION`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceipt" ADD COLUMN IF NOT EXISTS "supplierName" TEXT`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceipt" ADD COLUMN IF NOT EXISTS "invoiceNumber" TEXT`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceipt" ADD COLUMN IF NOT EXISTS "purchaseDate" TEXT`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceipt" ADD COLUMN IF NOT EXISTS "subtotal" DOUBLE PRECISION`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceipt" ADD COLUMN IF NOT EXISTS "discount" DOUBLE PRECISION`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceipt" ADD COLUMN IF NOT EXISTS "tax" DOUBLE PRECISION`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceipt" ADD COLUMN IF NOT EXISTS "total" DOUBLE PRECISION`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceiptItem" ADD COLUMN IF NOT EXISTS "manufacturer" TEXT`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceiptItem" ALTER COLUMN "medicineName" DROP NOT NULL`).catch(() => {});
		// Why the OCR asked a human to look at a line, kept alongside the line so
		// the reason survives the upload and is shown on the review screen.
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceiptItem" ADD COLUMN IF NOT EXISTS "needsReview" BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceiptItem" ADD COLUMN IF NOT EXISTS "reviewReasons" TEXT`).catch(() => {});
		await prisma.$executeRawUnsafe(`ALTER TABLE "StockTransaction" ADD COLUMN IF NOT EXISTS "batchId" TEXT`).catch(() => {});
		await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StockTransaction_batchId_idx" ON "StockTransaction"("batchId")`).catch(() => {});
	})().catch((error) => {
		inventoryRedesignPromise = null;
		throw error;
	});
	return inventoryRedesignPromise;
};

const ensureStockSchema = async () => {
	if (!stockSchemaPromise) {
		stockSchemaPromise = (async () => {
			// Fast path: tables already exist — skip heavy DDL (critical on Vercel cold starts).
			try {
				await prisma.$queryRaw`SELECT 1 FROM "StockReceipt" LIMIT 1`;
				await prisma.$queryRaw`SELECT 1 FROM "StockBatch" LIMIT 1`;
				await prisma.$queryRaw`SELECT 1 FROM "StockTransaction" LIMIT 1`;
				await ensureInventoryRedesignColumns();
				await ensureMedicineSearchIndexes();
				return;
			} catch {
				// Fall through and create missing tables.
			}

			await prisma.$executeRawUnsafe(`
				CREATE TABLE IF NOT EXISTS "StockReceipt" (
					"id" TEXT NOT NULL,
					"fileName" TEXT NOT NULL,
					"mimeType" TEXT NOT NULL,
					"fileHash" TEXT NOT NULL,
					"fileData" BYTEA NOT NULL,
					"status" TEXT NOT NULL DEFAULT 'PROCESSING',
					"uploadedBy" TEXT NOT NULL,
					"uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
					"processedAt" TIMESTAMP(3),
					"confirmedBy" TEXT,
					"confirmedAt" TIMESTAMP(3),
					"errorMessage" TEXT,
					CONSTRAINT "StockReceipt_pkey" PRIMARY KEY ("id")
				)
			`);
			await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "StockReceipt_fileHash_key" ON "StockReceipt"("fileHash")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StockReceipt_status_uploadedAt_idx" ON "StockReceipt"("status", "uploadedAt")`);

			await prisma.$executeRawUnsafe(`
				CREATE TABLE IF NOT EXISTS "StockReceiptItem" (
					"id" TEXT NOT NULL,
					"receiptId" TEXT NOT NULL,
					"medicineName" TEXT,
					"brandName" TEXT,
					"genericName" TEXT,
					"strength" TEXT,
					"dosageForm" TEXT,
					"packSize" TEXT,
					"quantity" INTEGER,
					"unitPrice" DOUBLE PRECISION,
					"totalPrice" DOUBLE PRECISION,
					"batchNumber" TEXT,
					"expiryDate" TEXT,
					"confidence" DOUBLE PRECISION NOT NULL DEFAULT 0,
					"needsReview" BOOLEAN NOT NULL DEFAULT false,
					"reviewReasons" TEXT,
					"matchStatus" TEXT NOT NULL DEFAULT 'UNMATCHED',
					"matchedMedicineId" TEXT,
					CONSTRAINT "StockReceiptItem_pkey" PRIMARY KEY ("id")
				)
			`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StockReceiptItem_receiptId_idx" ON "StockReceiptItem"("receiptId")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StockReceiptItem_matchedMedicineId_idx" ON "StockReceiptItem"("matchedMedicineId")`);

			await prisma.$executeRawUnsafe(`
				CREATE TABLE IF NOT EXISTS "StockTransaction" (
					"id" TEXT NOT NULL,
					"receiptId" TEXT,
					"medicineId" TEXT NOT NULL,
					"transactionType" TEXT NOT NULL,
					"quantity" INTEGER NOT NULL,
					"previousStock" INTEGER NOT NULL,
					"newStock" INTEGER NOT NULL,
					"batchNumber" TEXT,
					"expiryDate" TEXT,
					"reason" TEXT,
					"createdBy" TEXT NOT NULL,
					"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
					CONSTRAINT "StockTransaction_pkey" PRIMARY KEY ("id")
				)
			`);
			await prisma.$executeRawUnsafe(`ALTER TABLE "StockTransaction" ALTER COLUMN "receiptId" DROP NOT NULL`).catch(() => {});
			await prisma.$executeRawUnsafe(`ALTER TABLE "StockTransaction" ADD COLUMN IF NOT EXISTS "reason" TEXT`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StockTransaction_medicineId_createdAt_idx" ON "StockTransaction"("medicineId", "createdAt")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StockTransaction_receiptId_idx" ON "StockTransaction"("receiptId")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StockTransaction_transactionType_createdAt_idx" ON "StockTransaction"("transactionType", "createdAt")`);

			await prisma.$executeRawUnsafe(`
				CREATE TABLE IF NOT EXISTS "StockBatch" (
					"id" TEXT NOT NULL,
					"medicineId" TEXT NOT NULL,
					"batchNumber" TEXT,
					"expiryDate" TIMESTAMP(3),
					"quantity" INTEGER NOT NULL DEFAULT 0,
					"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
					"updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
					CONSTRAINT "StockBatch_pkey" PRIMARY KEY ("id")
				)
			`);
			await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "StockBatch_medicineId_batchNumber_key" ON "StockBatch"("medicineId", "batchNumber")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StockBatch_expiryDate_idx" ON "StockBatch"("expiryDate")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StockBatch_medicineId_expiryDate_idx" ON "StockBatch"("medicineId", "expiryDate")`);

			await prisma.$executeRawUnsafe(`
				CREATE TABLE IF NOT EXISTS "PushSubscription" (
					"id" TEXT NOT NULL,
					"endpoint" TEXT NOT NULL,
					"p256dh" TEXT NOT NULL,
					"auth" TEXT NOT NULL,
					"userAgent" TEXT,
					"createdBy" TEXT,
					"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
					"updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
					CONSTRAINT "PushSubscription_pkey" PRIMARY KEY ("id")
				)
			`);
			await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "PushSubscription_endpoint_key" ON "PushSubscription"("endpoint")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PushSubscription_createdAt_idx" ON "PushSubscription"("createdAt")`);

			// Best-effort FKs (ignore if already present or data conflicts)
			const fkStatements = [
				`ALTER TABLE "StockReceiptItem" DROP CONSTRAINT IF EXISTS "StockReceiptItem_receiptId_fkey"`,
				`ALTER TABLE "StockReceiptItem" ADD CONSTRAINT "StockReceiptItem_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "StockReceipt"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
				`ALTER TABLE "StockReceiptItem" DROP CONSTRAINT IF EXISTS "StockReceiptItem_matchedMedicineId_fkey"`,
				`ALTER TABLE "StockReceiptItem" ADD CONSTRAINT "StockReceiptItem_matchedMedicineId_fkey" FOREIGN KEY ("matchedMedicineId") REFERENCES "Medicine"("id") ON DELETE SET NULL ON UPDATE CASCADE`,
				`ALTER TABLE "StockTransaction" DROP CONSTRAINT IF EXISTS "StockTransaction_receiptId_fkey"`,
				`ALTER TABLE "StockTransaction" ADD CONSTRAINT "StockTransaction_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "StockReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE`,
				`ALTER TABLE "StockTransaction" DROP CONSTRAINT IF EXISTS "StockTransaction_medicineId_fkey"`,
				`ALTER TABLE "StockTransaction" ADD CONSTRAINT "StockTransaction_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE RESTRICT ON UPDATE CASCADE`,
				`ALTER TABLE "StockBatch" DROP CONSTRAINT IF EXISTS "StockBatch_medicineId_fkey"`,
				`ALTER TABLE "StockBatch" ADD CONSTRAINT "StockBatch_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
			];
			for (const statement of fkStatements) {
				await prisma.$executeRawUnsafe(statement).catch(() => {});
			}
			await ensureInventoryRedesignColumns();
			await ensureMedicineSearchIndexes();
		})().catch((error) => {
			stockSchemaPromise = null;
			throw error;
		});
	}
	return stockSchemaPromise;
};

const requireStockSchema = async (_req, _res, next) => {
	try {
		await ensureStockSchema();
		next();
	} catch (error) {
		next(error);
	}
};
let purchasingSchemaPromise = null;
const ensurePurchasingSchema = async () => {
	if (!purchasingSchemaPromise) {
		purchasingSchemaPromise = (async () => {
			await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "Supplier" ("id" TEXT NOT NULL, "name" TEXT NOT NULL, "contactName" TEXT, "phone" TEXT, "email" TEXT, "address" TEXT, "notes" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "Supplier_pkey" PRIMARY KEY ("id"))`);
			await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Supplier_name_key" ON "Supplier"("name")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Supplier_phone_idx" ON "Supplier"("phone")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Supplier_isActive_idx" ON "Supplier"("isActive")`);
			await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceipt" ADD COLUMN IF NOT EXISTS "supplierId" TEXT`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "StockReceipt_supplierId_idx" ON "StockReceipt"("supplierId")`);
			const supplierForeignKey = await prisma.$queryRawUnsafe(`SELECT 1 FROM pg_constraint WHERE conname = 'StockReceipt_supplierId_fkey' LIMIT 1`).catch(() => []);
			if (!supplierForeignKey.length) {
				await prisma.$executeRawUnsafe(`ALTER TABLE "StockReceipt" ADD CONSTRAINT "StockReceipt_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE`);
			}
			await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "PurchaseOrder" ("id" TEXT NOT NULL, "orderNumber" TEXT NOT NULL, "supplierId" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'DRAFT', "expectedDate" TIMESTAMP(3), "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0, "notes" TEXT, "createdBy" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "orderedAt" TIMESTAMP(3), "receivedAt" TIMESTAMP(3), CONSTRAINT "PurchaseOrder_pkey" PRIMARY KEY ("id"), CONSTRAINT "PurchaseOrder_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE)`);
			await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "PurchaseOrder_orderNumber_key" ON "PurchaseOrder"("orderNumber")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PurchaseOrder_supplierId_createdAt_idx" ON "PurchaseOrder"("supplierId", "createdAt")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PurchaseOrder_status_createdAt_idx" ON "PurchaseOrder"("status", "createdAt")`);
			await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "PurchaseOrderItem" ("id" TEXT NOT NULL, "purchaseOrderId" TEXT NOT NULL, "medicineId" TEXT NOT NULL, "medicineName" TEXT NOT NULL, "strength" TEXT, "dosageForm" TEXT, "orderedQty" INTEGER NOT NULL, "receivedQty" INTEGER NOT NULL DEFAULT 0, "unitCost" DOUBLE PRECISION NOT NULL, "sellingPrice" DOUBLE PRECISION, "lineTotal" DOUBLE PRECISION NOT NULL, CONSTRAINT "PurchaseOrderItem_pkey" PRIMARY KEY ("id"), CONSTRAINT "PurchaseOrderItem_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "PurchaseOrderItem_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE RESTRICT ON UPDATE CASCADE)`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PurchaseOrderItem_purchaseOrderId_idx" ON "PurchaseOrderItem"("purchaseOrderId")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PurchaseOrderItem_medicineId_idx" ON "PurchaseOrderItem"("medicineId")`);
			await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "PurchaseOrderReceipt" ("id" TEXT NOT NULL, "purchaseOrderId" TEXT NOT NULL, "receivedBy" TEXT NOT NULL, "notes" TEXT, "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "PurchaseOrderReceipt_pkey" PRIMARY KEY ("id"), CONSTRAINT "PurchaseOrderReceipt_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE)`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PurchaseOrderReceipt_purchaseOrderId_receivedAt_idx" ON "PurchaseOrderReceipt"("purchaseOrderId", "receivedAt")`);
			await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "PurchaseOrderReceiptItem" ("id" TEXT NOT NULL, "receiptId" TEXT NOT NULL, "purchaseOrderItemId" TEXT NOT NULL, "batchId" TEXT, "batchNumber" TEXT, "expiryDate" TEXT NOT NULL, "quantity" INTEGER NOT NULL, "unitCost" DOUBLE PRECISION NOT NULL, CONSTRAINT "PurchaseOrderReceiptItem_pkey" PRIMARY KEY ("id"), CONSTRAINT "PurchaseOrderReceiptItem_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "PurchaseOrderReceipt"("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "PurchaseOrderReceiptItem_purchaseOrderItemId_fkey" FOREIGN KEY ("purchaseOrderItemId") REFERENCES "PurchaseOrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE)`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PurchaseOrderReceiptItem_receiptId_idx" ON "PurchaseOrderReceiptItem"("receiptId")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PurchaseOrderReceiptItem_purchaseOrderItemId_idx" ON "PurchaseOrderReceiptItem"("purchaseOrderItemId")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "PurchaseOrderReceiptItem_batchId_idx" ON "PurchaseOrderReceiptItem"("batchId")`);
		})().catch((error) => { purchasingSchemaPromise = null; throw error; });
	}
	return purchasingSchemaPromise;
};
const requirePurchasingSchema = async (_req, _res, next) => {
	try { await ensureStockSchema(); await ensurePurchasingSchema(); next(); }
	catch (error) { next(error); }
};


let salesSchemaPromise = null;
const ensureSalesSchema = async () => {
	if (!salesSchemaPromise) {
		salesSchemaPromise = (async () => {
			await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "Customer" ("id" TEXT NOT NULL, "name" TEXT NOT NULL, "phone" TEXT, "email" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "Customer_pkey" PRIMARY KEY ("id"))`);
			await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Customer_phone_key" ON "Customer"("phone")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Customer_name_idx" ON "Customer"("name")`);
			await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "Sale" ("id" TEXT NOT NULL, "invoiceNumber" TEXT NOT NULL, "customerId" TEXT, "customerName" TEXT NOT NULL, "customerPhone" TEXT, "subtotal" DOUBLE PRECISION NOT NULL, "discount" DOUBLE PRECISION NOT NULL DEFAULT 0, "tax" DOUBLE PRECISION NOT NULL DEFAULT 0, "total" DOUBLE PRECISION NOT NULL, "paymentMethod" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'COMPLETED', "soldBy" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "Sale_pkey" PRIMARY KEY ("id"), CONSTRAINT "Sale_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE)`);
			await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Sale_invoiceNumber_key" ON "Sale"("invoiceNumber")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Sale_createdAt_idx" ON "Sale"("createdAt")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Sale_customerId_createdAt_idx" ON "Sale"("customerId", "createdAt")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Sale_status_createdAt_idx" ON "Sale"("status", "createdAt")`);
			await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "SaleItem" ("id" TEXT NOT NULL, "saleId" TEXT NOT NULL, "medicineId" TEXT NOT NULL, "batchId" TEXT, "medicineName" TEXT NOT NULL, "strength" TEXT, "dosageForm" TEXT, "batchNumber" TEXT, "expiryDate" TEXT, "quantity" INTEGER NOT NULL, "unitPrice" DOUBLE PRECISION NOT NULL, "lineTotal" DOUBLE PRECISION NOT NULL, CONSTRAINT "SaleItem_pkey" PRIMARY KEY ("id"), CONSTRAINT "SaleItem_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "SaleItem_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE RESTRICT ON UPDATE CASCADE)`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SaleItem_saleId_idx" ON "SaleItem"("saleId")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SaleItem_medicineId_idx" ON "SaleItem"("medicineId")`);
			await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "SaleItem_batchId_idx" ON "SaleItem"("batchId")`);
		})().catch((error) => { salesSchemaPromise = null; throw error; });
	}
	return salesSchemaPromise;
};
const requireSalesSchema = async (_req, _res, next) => {
	try { await ensureStockSchema(); await ensureSalesSchema(); next(); }
	catch (error) { next(error); }
};

const allowedOrigins = (() => {
	const raw = process.env.FRONTEND_URL || 'http://localhost:5173';
	const list = String(raw).split(',').map((origin) => origin.trim()).filter(Boolean);
	const normalized = new Set();
	for (const origin of list) {
		if (/^https?:\/\//i.test(origin)) {
			normalized.add(origin.replace(/\/$/, ''));
		} else {
			normalized.add(`https://${origin.replace(/\/$/, '')}`);
			normalized.add(`http://${origin.replace(/\/$/, '')}`);
		}
	}
	// Always allow local Vite during development.
	normalized.add('http://localhost:5173');
	normalized.add('http://127.0.0.1:5173');
	return [...normalized];
})();

app.use(cors({
	origin(origin, callback) {
		if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
		return callback(null, false);
	},
	credentials: true,
}));
app.use(express.json({ limit: '16kb' }));

const MAX_RECEIPT_SIZE = 10 * 1024 * 1024;
const RECEIPT_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'application/pdf']);
const receiptUpload = multer({
	storage: multer.memoryStorage(),
	limits: { fileSize: MAX_RECEIPT_SIZE, files: 1 },
	fileFilter: (_req, file, callback) => callback(null, RECEIPT_MIME_TYPES.has(file.mimetype)),
});

const receiveReceipt = (req, res, next) => receiptUpload.single('receipt')(req, res, (error) => {
	if (error) return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'Receipt must be 10 MB or smaller' : 'Upload a JPG, PNG, or PDF receipt' });
	next();
});

const getAdminPassword = () => process.env.ADMIN_LOGIN_PASSWORD || process.env.ADMIN_API_KEY;
// Prefer ADMIN_JWT_SECRET for token HMAC; fall back to login password/API key.
const getAdminSigningSecret = () => process.env.ADMIN_JWT_SECRET || getAdminPassword();
const getAdminSecret = getAdminPassword;

const LOW_STOCK_THRESHOLD = Number.parseInt(process.env.LOW_STOCK_THRESHOLD, 10);
const EXPIRY_WARNING_DAYS = Number.parseInt(process.env.EXPIRY_WARNING_DAYS, 10);
const resolvedLowStockThreshold = Number.isInteger(LOW_STOCK_THRESHOLD) && LOW_STOCK_THRESHOLD >= 0 ? LOW_STOCK_THRESHOLD : 10;
const resolvedExpiryWarningDays = Number.isInteger(EXPIRY_WARNING_DAYS) && EXPIRY_WARNING_DAYS > 0 ? EXPIRY_WARNING_DAYS : 90;

const rateLimitBuckets = globalThis.__pharmacyRateLimits || new Map();
if (process.env.NODE_ENV !== 'production') {
	globalThis.__pharmacyRateLimits = rateLimitBuckets;
}

const rateLimit = (bucketName, maxRequests, windowMs) => (req, res, next) => {
	const forwarded = req.get('x-forwarded-for');
	const ip = (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) || req.ip || req.socket?.remoteAddress || 'unknown';
	const key = `${bucketName}:${ip}`;
	const now = Date.now();
	let bucket = rateLimitBuckets.get(key);
	if (!bucket || bucket.resetAt <= now) {
		bucket = { count: 0, resetAt: now + windowMs };
		rateLimitBuckets.set(key, bucket);
	}
	bucket.count += 1;
	if (bucket.count > maxRequests) {
		return res.status(429).json({ error: 'Too many requests. Please wait and try again.' });
	}
	next();
};

const parseLimitOffset = (query, defaultLimit = 50, maxLimit = 100) => {
	const requestedLimit = Number.parseInt(query.limit, 10);
	const requestedOffset = Number.parseInt(query.offset, 10);
	const requestedPage = Number.parseInt(query.page, 10);
	const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), maxLimit) : defaultLimit;
	if (Number.isInteger(requestedOffset) && requestedOffset >= 0) {
		return { limit, offset: requestedOffset, page: Math.floor(requestedOffset / limit) + 1 };
	}
	const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
	return { limit, offset: (page - 1) * limit, page };
};

const MEDICINE_LIST_SELECT = Prisma.sql`
	"id", "brandName", "genericName", "manufacturer", "strength", "dosageForm", "description", "barcode",
	"availableQty", "piece_price", "box_price", "isActive", "createdAt", "updatedAt"
`;

const mapMedicineRow = (medicine, { includePurchaseCost = false } = {}) => {
	const dosageForm = medicine.dosageForm || 'Other';
	const mapped = {
		id: medicine.id,
		brandName: medicine.brandName,
		barcode: medicine.barcode || null,
		name: medicine.brandName,
		genericName: medicine.genericName,
		manufacturer: medicine.manufacturer,
		strength: medicine.strength,
		dosageForm,
		type: dosageForm,
		category: dosageForm,
		description: medicine.description || null,
		availableQty: Number(medicine.availableQty || 0),
		sellingPrice: Number(medicine.piece_price ?? medicine.singlePiecePrice ?? 0),
		singlePiecePrice: Number(medicine.piece_price ?? medicine.singlePiecePrice ?? 0),
		fullBoxPrice: Number(medicine.box_price ?? medicine.fullBoxPrice ?? 0),
		isActive: medicine.isActive !== false,
		status: medicine.isActive === false ? 'inactive' : (Number(medicine.availableQty || 0) > 0 ? 'in_stock' : 'out_of_stock'),
		createdAt: medicine.createdAt,
		updatedAt: medicine.updatedAt,
	};
	if (includePurchaseCost) {
		mapped.purchasePrice = Number(medicine.purchasePrice ?? 0);
	}
	return mapped;
};

const escapeIlikePattern = (value) => String(value || '').replace(/[\\%_]/g, '\\$&');

const createAdminToken = () => {
	const payload = Buffer.from(JSON.stringify({
		sub: 'admin',
		exp: Date.now() + (8 * 60 * 60 * 1000),
	})).toString('base64url');
	const signature = crypto.createHmac('sha256', getAdminSigningSecret()).update(payload).digest('base64url');
	return `${payload}.${signature}`;
};

const requireAdmin = (req, res, next) => {
	const token = req.get('authorization')?.replace(/^Bearer\s+/i, '');
	const [payload, signature] = token?.split('.') || [];
	const secret = getAdminSigningSecret();

	if (!secret || !payload || !signature) {
		return res.status(401).json({ error: 'Admin login required' });
	}

	const expectedSignature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
	const validSignature = signature.length === expectedSignature.length
		&& crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature));

	try {
		const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
		if (!validSignature || claims.sub !== 'admin' || claims.exp < Date.now()) {
			return res.status(401).json({ error: 'Admin session expired' });
		}
		req.adminId = claims.sub;
	} catch {
		return res.status(401).json({ error: 'Invalid admin session' });
	}

	next();
};

const mailFrom = process.env.MAIL_FROM || process.env.SMTP_USER;
const mailTransport = process.env.SMTP_HOST && mailFrom
	? nodemailer.createTransport({
		host: process.env.SMTP_HOST,
		port: Number(process.env.SMTP_PORT || 587),
		secure: process.env.SMTP_SECURE === 'true',
		auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
	})
	: null;

const sendAdminAlertEmail = async (subject, text) => {
	if (!mailTransport) return { sent: false, reason: 'smtp-not-configured' };
	const to = process.env.ADMIN_ALERT_EMAIL || mailFrom;
	if (!to) return { sent: false, reason: 'smtp-not-configured' };
	await mailTransport.sendMail({ from: mailFrom, to, subject, text });
	return { sent: true, reason: 'sent', to };
};

const getVapidConfig = () => {
	const publicKey = process.env.VAPID_PUBLIC_KEY;
	const privateKey = process.env.VAPID_PRIVATE_KEY;
	const subject = process.env.VAPID_SUBJECT || process.env.MAIL_FROM || 'mailto:admin@apollo-pharmacy.local';
	if (!publicKey || !privateKey) return null;
	return { publicKey, privateKey, subject };
};

const configureWebPush = () => {
	const vapid = getVapidConfig();
	if (!vapid) return false;
	webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
	return true;
};

const listExpiringBatches = async (days) => {
	const today = new Date();
	const warningDate = new Date(today);
	warningDate.setUTCDate(warningDate.getUTCDate() + days);
	const rows = await prisma.$queryRaw(Prisma.sql`
		SELECT b.*, m."brandName", m."strength"
		FROM "StockBatch" b
		JOIN "Medicine" m ON m."id" = b."medicineId"
		WHERE b."quantity" > 0 AND b."expiryDate" IS NOT NULL AND b."expiryDate" <= ${warningDate}
		ORDER BY b."expiryDate" ASC
		LIMIT 500
	`);
	return { rows, today, days };
};

const sendExpiryPushNotifications = async ({ days, title, body }) => {
	if (!configureWebPush()) return { sent: false, reason: 'vapid-not-configured', delivered: 0, removed: 0 };
	const subscriptions = await prisma.$queryRaw(Prisma.sql`
		SELECT "id", "endpoint", "p256dh", "auth" FROM "PushSubscription"
	`);
	if (subscriptions.length === 0) return { sent: true, reason: 'no-subscribers', delivered: 0, removed: 0 };

	const payload = JSON.stringify({
		title: title || 'Apollo Pharmacy expiry alert',
		body: body || 'Check expiring or expired medicine batches.',
		url: '/admin',
		days,
	});

	let delivered = 0;
	let removed = 0;
	for (const subscription of subscriptions) {
		try {
			await webpush.sendNotification({
				endpoint: subscription.endpoint,
				keys: { p256dh: subscription.p256dh, auth: subscription.auth },
			}, payload);
			delivered += 1;
		} catch (pushError) {
			const statusCode = pushError.statusCode || pushError.status;
			if (statusCode === 404 || statusCode === 410) {
				await prisma.$executeRaw(Prisma.sql`DELETE FROM "PushSubscription" WHERE "id" = ${subscription.id}`);
				removed += 1;
			} else {
				console.error('Push notification failed:', pushError.message || pushError);
			}
		}
	}
	return { sent: delivered > 0, reason: delivered > 0 ? 'sent' : 'delivery-failed', delivered, removed, subscribers: subscriptions.length };
};

const requireCronOrAdmin = (req, res, next) => {
	const cronSecret = process.env.CRON_SECRET;
	const provided = req.get('x-cron-secret') || req.get('authorization')?.replace(/^Bearer\s+/i, '');
	if (cronSecret && provided && provided === cronSecret) {
		req.adminId = 'cron';
		return next();
	}
	return requireAdmin(req, res, next);
};

const monthNameToNumber = {
	jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
	may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
	sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const endOfMonthUtc = (year, month) => new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));

/** Parse OCR / admin expiry strings into a Date. Never throws; returns null if unusable. */
const parseExpiryDate = (value) => {
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
	if (typeof value === 'number' && Number.isFinite(value)) {
		const fromNumber = new Date(value);
		return Number.isNaN(fromNumber.getTime()) ? null : fromNumber;
	}
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed || /^n\/?a$/i.test(trimmed) || /^unknown$/i.test(trimmed)) return null;

	const isValidCalendarDate = (year, month, day) => {
		if (!Number.isInteger(year) || year < 1900 || year > 2200
			|| !Number.isInteger(month) || month < 1 || month > 12
			|| !Number.isInteger(day) || day < 1 || day > 31) return false;
		const check = new Date(Date.UTC(year, month - 1, day));
		return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
	};
	const isoDay = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
	if (isoDay) {
		const [year, month, day] = isoDay.slice(1).map(Number);
		return isValidCalendarDate(year, month, day) ? new Date(Date.UTC(year, month - 1, day, 12, 0, 0)) : null;
	}

	const isoMonth = trimmed.match(/^(\d{4})-(\d{1,2})$/);
	if (isoMonth) {
		const year = Number(isoMonth[1]);
		const month = Number(isoMonth[2]);
		return isValidCalendarDate(year, month, 1) ? endOfMonthUtc(year, month) : null;
	}

	const slash = trimmed.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
	if (slash) {
		let day = Number(slash[1]);
		let month = Number(slash[2]);
		let year = Number(slash[3]);
		if (year < 100) year += 2000;
		// Pharmacy OCR in BD commonly prints DD/MM/YYYY; if first part > 12 treat as day-first.
		if (day > 12 && month <= 12) {
			// day/month already correct
		} else if (month > 12 && day <= 12) {
			[day, month] = [month, day];
		}
		// else keep DD/MM preference
		if (!isValidCalendarDate(year, month, day)) return null;
		return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
	}

	const monthYearNum = trimmed.match(/^(\d{1,2})[\/\-. ](\d{4})$/);
	if (monthYearNum) {
		const year = Number(monthYearNum[2]);
		const month = Number(monthYearNum[1]);
		if (year < 1900 || year > 2200 || month < 1 || month > 12) return null;
		return endOfMonthUtc(year, month);
	}

	const namedMonth = trimmed.match(/^([A-Za-z]{3,9})\.?\s+(\d{4})$/);
	if (namedMonth) {
		const month = monthNameToNumber[namedMonth[1].toLowerCase()];
		const year = Number(namedMonth[2]);
		if (month && year >= 1900 && year <= 2200) return endOfMonthUtc(year, month);
	}

	const namedDay = trimmed.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{4})$/);
	if (namedDay) {
		const month = monthNameToNumber[namedDay[2].toLowerCase()];
		const day = Number(namedDay[1]);
		const year = Number(namedDay[3]);
		if (month && isValidCalendarDate(year, month, day)) {
			return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
		}
	}

	// Do not let the permissive Date parser silently reinterpret unknown formats.
};

const normalizeBatchNumber = (value) => {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
};

const expiryDateToStorageString = (date) => date.toISOString().slice(0, 10);

/**
 * Batch identity policy:
 * - Non-empty batchNumber → unique per (medicineId, batchNumber); expiry updated on add.
 * - Empty/null batchNumber → one row per medicineId + calendar expiry day (batchNumber stays NULL).
 *   Postgres unique(medicineId, NULL) allows multiple NULL batch rows, so we match by expiry date.
 */
const findStockBatch = async (tx, medicineId, batchNumber, expiryDate) => {
	if (batchNumber) {
		const rows = await tx.$queryRaw(Prisma.sql`
			SELECT * FROM "StockBatch" WHERE "medicineId" = ${medicineId} AND "batchNumber" = ${batchNumber} LIMIT 1
		`);
		return rows[0] || null;
	}
	const rows = await tx.$queryRaw(Prisma.sql`
		SELECT * FROM "StockBatch"
		WHERE "medicineId" = ${medicineId} AND "batchNumber" IS NULL
		AND (("expiryDate" IS NULL AND ${expiryDate}::timestamp IS NULL)
			OR ("expiryDate" IS NOT NULL AND ${expiryDate}::timestamp IS NOT NULL AND ("expiryDate")::date = (${expiryDate}::timestamp)::date))
		LIMIT 1
	`);
	return rows[0] || null;
};

const recomputeMedicineQty = async (tx, medicineId) => {
	// Sellable stock excludes expired batches.
	const rows = await tx.$queryRaw(Prisma.sql`
		SELECT COALESCE(SUM("quantity"), 0)::int AS "total"
		FROM "StockBatch"
		WHERE "medicineId" = ${medicineId}
			AND "quantity" > 0
			AND ("expiryDate" IS NULL OR "expiryDate"::date >= CURRENT_DATE)
	`);
	const total = Number(rows[0]?.total || 0);
	await tx.$executeRaw(Prisma.sql`
		UPDATE "Medicine" SET "availableQty" = ${total}, "updatedAt" = NOW() WHERE "id" = ${medicineId}
	`);
	return total;
};

/** If Medicine.availableQty exists but no StockBatch rows yet, seed one row so recompute cannot wipe legacy stock. */
const seedLegacyStockBatchIfNeeded = async (tx, medicineId) => {
	const medicines = await tx.$queryRaw(Prisma.sql`SELECT "availableQty" FROM "Medicine" WHERE "id" = ${medicineId}`);
	if (medicines.length === 0) return;
	const availableQty = Number(medicines[0].availableQty || 0);
	const sumRows = await tx.$queryRaw(Prisma.sql`
		SELECT COALESCE(SUM("quantity"), 0)::int AS "total" FROM "StockBatch" WHERE "medicineId" = ${medicineId}
	`);
	const batchTotal = Number(sumRows[0]?.total || 0);
	if (availableQty > 0 && batchTotal === 0) {
		await tx.$executeRaw(Prisma.sql`
			INSERT INTO "StockBatch" ("id", "medicineId", "batchNumber", "expiryDate", "quantity", "createdAt", "updatedAt")
			VALUES (${crypto.randomUUID()}, ${medicineId}, NULL, NULL, ${availableQty}, NOW(), NOW())
		`);
	}
};

const addToStockBatch = async (tx, {
	medicineId,
	batchNumber,
	expiryDate,
	quantityDelta,
	purchasePrice = null,
	sellingPrice = null,
}) => {
	const existing = await findStockBatch(tx, medicineId, batchNumber, expiryDate);
	if (existing) {
		const nextQty = Number(existing.quantity) + quantityDelta;
		if (nextQty < 0) throw Object.assign(new Error('Batch quantity cannot go below zero'), { statusCode: 400 });
		const nextPurchase = purchasePrice != null && Number.isFinite(Number(purchasePrice)) ? Number(purchasePrice) : existing.purchasePrice;
		const nextSelling = sellingPrice != null && Number.isFinite(Number(sellingPrice)) ? Number(sellingPrice) : existing.sellingPrice;
		await tx.$executeRaw(Prisma.sql`
			UPDATE "StockBatch"
			SET "quantity" = ${nextQty},
				"expiryDate" = ${expiryDate || existing.expiryDate},
				"purchasePrice" = ${nextPurchase},
				"sellingPrice" = ${nextSelling},
				"updatedAt" = NOW()
			WHERE "id" = ${existing.id}
		`);
		return {
			...existing,
			quantity: nextQty,
			expiryDate: expiryDate || existing.expiryDate,
			purchasePrice: nextPurchase,
			sellingPrice: nextSelling,
		};
	}
	if (quantityDelta < 0) throw Object.assign(new Error('No matching batch to reduce'), { statusCode: 400 });
	const id = crypto.randomUUID();
	const purchase = purchasePrice != null && Number.isFinite(Number(purchasePrice)) ? Number(purchasePrice) : null;
	const selling = sellingPrice != null && Number.isFinite(Number(sellingPrice)) ? Number(sellingPrice) : null;
	await tx.$executeRaw(Prisma.sql`
		INSERT INTO "StockBatch" ("id", "medicineId", "batchNumber", "expiryDate", "quantity", "purchasePrice", "sellingPrice", "createdAt", "updatedAt")
		VALUES (${id}, ${medicineId}, ${batchNumber}, ${expiryDate}, ${quantityDelta}, ${purchase}, ${selling}, NOW(), NOW())
	`);
	return { id, medicineId, batchNumber, expiryDate, quantity: quantityDelta, purchasePrice: purchase, sellingPrice: selling };
};

const reduceStockAcrossBatches = async (tx, medicineId, amount) => {
	let remaining = amount;
	const batches = await tx.$queryRaw(Prisma.sql`
		SELECT * FROM "StockBatch"
		WHERE "medicineId" = ${medicineId} AND "quantity" > 0
			AND ("expiryDate" IS NULL OR "expiryDate"::date >= CURRENT_DATE)
		ORDER BY CASE WHEN "expiryDate" IS NULL THEN 1 ELSE 0 END, "expiryDate" ASC, "createdAt" ASC
		FOR UPDATE
	`);
	for (const batch of batches) {
		if (remaining <= 0) break;
		const take = Math.min(Number(batch.quantity), remaining);
		await tx.$executeRaw(Prisma.sql`
			UPDATE "StockBatch" SET "quantity" = ${Number(batch.quantity) - take}, "updatedAt" = NOW() WHERE "id" = ${batch.id}
		`);
		remaining -= take;
	}
	if (remaining > 0) throw Object.assign(new Error('Not enough sellable (non-expired) batch quantity to reduce stock'), { statusCode: 400 });
};

const writeStockTransaction = async (tx, {
	receiptId = null,
	medicineId,
	batchId = null,
	transactionType,
	quantity,
	previousStock,
	newStock,
	batchNumber = null,
	expiryDate = null,
	reason = null,
	createdBy,
}) => {
	const expiryStored = expiryDate instanceof Date ? expiryDateToStorageString(expiryDate) : (expiryDate || null);
	await tx.$executeRaw(Prisma.sql`
		INSERT INTO "StockTransaction" (
			"id", "receiptId", "medicineId", "batchId", "transactionType", "quantity", "previousStock", "newStock",
			"batchNumber", "expiryDate", "reason", "createdBy", "createdAt"
		) VALUES (
			${crypto.randomUUID()}, ${receiptId}, ${medicineId}, ${batchId}, ${transactionType}, ${quantity},
			${previousStock}, ${newStock}, ${batchNumber}, ${expiryStored}, ${reason}, ${createdBy}, NOW()
		)
	`);
};

const parseCsvLine = (line) => {
	const values = [];
	const pattern = /("(?:[^"]|"")*"|[^,]*)(?:,|$)/g;
	let match;
	while ((match = pattern.exec(line)) && match[0] !== '') {
		const value = match[1].trim();
		values.push(value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1).replace(/""/g, '"') : value);
		if (pattern.lastIndex >= line.length) break;
	}
	return values;
};

const normalizeMedicineText = (value) => String(value || '').toLowerCase()
	.replace(/milligrams?/g, 'mg')
	.replace(/tablets?/g, 'tablet')
	.replace(/capsules?/g, 'capsule')
	.replace(/[^a-z0-9]+/g, ' ')
	.trim();

const levenshtein = (left, right) => {
	const previous = Array.from({ length: right.length + 1 }, (_value, index) => index);
	for (let row = 1; row <= left.length; row += 1) {
		const current = [row];
		for (let column = 1; column <= right.length; column += 1) {
			current[column] = Math.min(
				current[column - 1] + 1,
				previous[column] + 1,
				previous[column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1),
			);
		}
		previous.splice(0, previous.length, ...current);
	}
	return previous[right.length];
};

const textSimilarity = (left, right) => {
	const normalizedLeft = normalizeMedicineText(left);
	const normalizedRight = normalizeMedicineText(right);
	if (!normalizedLeft || !normalizedRight) return 0;
	if (normalizedLeft === normalizedRight) return 1;
	if (normalizedLeft.includes(normalizedRight) || normalizedRight.includes(normalizedLeft)) return 0.9;
	return 1 - (levenshtein(normalizedLeft, normalizedRight) / Math.max(normalizedLeft.length, normalizedRight.length));
};

/**
 * Soft duplicate check for admin create. Never auto-merges.
 * Scores brand + optional generic/strength/manufacturer/dosageForm.
 */
const findSimilarMedicines = async ({
	brandName,
	genericName = '',
	strength = '',
	manufacturer = '',
	dosageForm = '',
	limit = 8,
} = {}) => {
	const brand = String(brandName || '').trim();
	if (brand.length < 2) return [];

	const brandPattern = `%${escapeIlikePattern(brand)}%`;
	const candidates = await prisma.$queryRaw(Prisma.sql`
		SELECT ${MEDICINE_LIST_SELECT} FROM "Medicine"
		WHERE "brandName" ILIKE ${brandPattern} ESCAPE '\\'
		ORDER BY
			CASE WHEN lower("brandName") = lower(${brand}) THEN 0 ELSE 1 END,
			"brandName" ASC
		LIMIT 40
	`);

	const ranked = candidates.map((medicine) => {
		const nameScore = textSimilarity(brand, medicine.brandName);
		const genericScore = genericName
			? textSimilarity(genericName, medicine.genericName)
			: 0.5;
		const strengthScore = strength
			? textSimilarity(strength, medicine.strength)
			: 0.5;
		const manufacturerScore = manufacturer
			? textSimilarity(manufacturer, medicine.manufacturer)
			: 0.5;
		const formScore = dosageForm && medicine.dosageForm
			? (normalizeDosageForm(dosageForm) === normalizeDosageForm(medicine.dosageForm) ? 1 : 0.3)
			: 0.5;
		const score = (nameScore * 0.45)
			+ (genericScore * 0.15)
			+ (strengthScore * 0.15)
			+ (manufacturerScore * 0.15)
			+ (formScore * 0.1);
		return { medicine, score };
	})
		.filter((row) => row.score >= 0.55)
		.sort((left, right) => right.score - left.score)
		.slice(0, limit);

	return ranked.map((row) => row.medicine);
};

/**
 * Extracts receipt data for upload.
 *
 * PaddleOCR (PP-OCRv5 via onnxruntime) is the primary engine because it keeps
 * bounding boxes, so line items come out of a recovered table instead of a flat
 * text blob. Tesseract stays as a fallback: it is slower and blind to geometry,
 * but it is battle-tested and needs no model download, so it still covers a cold
 * start or a Paddle-specific failure.
 *
 * Lazy-loaded so public medicine routes never pull either engine onto cold start.
 */
const extractReceiptData = async (file) => {
	const preferTesseract = String(process.env.RECEIPT_OCR_ENGINE || '').toLowerCase() === 'tesseract';
	const paddleDisabled = String(process.env.PADDLE_OCR_DISABLED || '').toLowerCase() === 'true';

	if (!preferTesseract && !paddleDisabled) {
		const { extractReceiptWithPaddle } = require('../receiptOcr');
		try {
			return await extractReceiptWithPaddle(file);
		} catch (paddleError) {
			// A 4xx means the file itself is unusable, so retrying cannot help.
			if (paddleError && paddleError.statusCode && paddleError.statusCode < 500) throw paddleError;
			logReceiptProcessStep('paddle_failed', Date.now(), {
				message: String(paddleError && paddleError.message ? paddleError.message : paddleError).slice(0, 200),
			});
		}
	}

	const { extractReceiptWithTesseract } = require('../receiptOcr');
	return extractReceiptWithTesseract(file);
};

/** In-flight process locks for this serverless isolate (prevents duplicate simultaneous OCR). */
const receiptProcessingLocks = globalThis.__pharmacyReceiptProcessingLocks || new Set();
if (process.env.NODE_ENV !== 'production') {
	globalThis.__pharmacyReceiptProcessingLocks = receiptProcessingLocks;
}

const MAX_RECEIPT_PROCESS_RETRIES = Number.parseInt(process.env.RECEIPT_MAX_PROCESS_RETRIES, 10) || 5;

const sanitizeReceiptErrorMessage = (message) => {
	const text = String(message || 'Receipt processing failed. Please try again.').replace(/\s+/g, ' ').trim();
	if (/timeout|RECEIPT_OCR_TIMEOUT|504|took too long/i.test(text)) {
		return 'Receipt processing took too long. Please try again.';
	}
	if (/scanned\/image-only pdf|scanned pdf ocr|little readable text/i.test(text)) {
		return 'Scanned PDF OCR is not currently supported. Please upload the receipt as JPG or PNG.';
	}
	if (/could not read|empty|corrupt|invalid pdf|unreadable|clearer/i.test(text)) {
		return 'Could not read this receipt. Please upload a clearer JPG or PNG.';
	}
	if (/OCR|tesseract|AI processing|DOMMatrix|pdf-parse|pdfjs/i.test(text)) {
		return 'AI processing failed. Please retry.';
	}
	return text.slice(0, 280);
};

const logReceiptProcessStep = (step, startedAt, extra = {}) => {
	console.info('[receipt-process]', { step, elapsedMs: Date.now() - startedAt, ...extra });
};

const markReceiptFailed = async (receiptId, message) => {
	const adminMessage = sanitizeReceiptErrorMessage(message);
	await prisma.$executeRaw(Prisma.sql`
		UPDATE "StockReceipt"
		SET "status" = 'FAILED', "errorMessage" = ${adminMessage}
		WHERE "id" = ${receiptId} AND "status" <> 'CONFIRMED'
	`);
	return adminMessage;
};

const getReceiptDetails = async (receiptId) => {
	const receipts = await prisma.$queryRaw(Prisma.sql`
		SELECT "id", "fileName", "mimeType", "status", "uploadedBy", "uploadedAt", "processedAt",
			"confirmedBy", "confirmedAt", "errorMessage",
			"supplierName", "invoiceNumber", "purchaseDate", "subtotal", "discount", "tax", "total"
		FROM "StockReceipt" WHERE "id" = ${receiptId}
	`);
	if (receipts.length === 0) return null;
	const items = await prisma.$queryRaw(Prisma.sql`
		SELECT i.*, m."brandName" AS "matchedBrandName", m."genericName" AS "matchedGenericName",
			m."strength" AS "matchedStrength", m."dosageForm" AS "matchedDosageForm",
			m."availableQty" AS "currentStock"
		FROM "StockReceiptItem" i LEFT JOIN "Medicine" m ON m."id" = i."matchedMedicineId"
		WHERE i."receiptId" = ${receiptId} ORDER BY i."id"
	`);
	// Reasons are stored as one string so a single column carries them, but the
	// review screen needs them separately to show each one against its line.
	const detailedItems = items.map((item) => ({
		...item,
		needsReview: item.needsReview === true,
		reviewReasonsList: String(item.reviewReasons || '')
			.split(' | ')
			.map((reason) => reason.trim())
			.filter(Boolean),
	}));
	const reviewItemCount = detailedItems.filter((item) => item.needsReview).length;
	return serializeDatabaseValue({
		...receipts[0],
		items: detailedItems,
		needsReview: reviewItemCount > 0,
		reviewItemCount,
	});
};

app.get('/api/health', (_req, res) => {
	res.json({ ok: true, service: 'pharmacy-api' });
});

app.post('/api/admin/login', rateLimit('admin-login', 5, 60_000), (req, res) => {
	const password = typeof req.body?.password === 'string' ? req.body.password : '';
	const secret = getAdminPassword();

	if (!secret || password.length === 0 || password !== secret) {
		return res.status(401).json({ error: 'Invalid admin credentials' });
	}

	res.json({ token: createAdminToken(), expiresIn: 8 * 60 * 60 });
});

app.get('/api/medicines', async (req, res, next) => {
	try {
		await ensureStockSchema().catch(() => {});
		const { limit, offset, page } = parseLimitOffset(req.query, 25, 100);
		const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
		const searchPattern = search ? `%${escapeIlikePattern(search)}%` : null;
		const wantFeatured = req.query.random === 'true' && !searchPattern;
		const dosageFormFilter = normalizeDosageForm(req.query.dosageForm || req.query.type || req.query.category);
		const includeInactive = req.query.includeInactive === 'true';
		const stockStatus = typeof req.query.stockStatus === 'string' ? req.query.stockStatus.trim().toLowerCase() : '';
		const activeFilter = includeInactive ? Prisma.empty : Prisma.sql`AND "isActive" = true`;
		const typeFilter = dosageFormFilter
			? Prisma.sql`AND "dosageForm" = ${dosageFormFilter}`
			: Prisma.empty;
		const stockFilter = stockStatus === 'out_of_stock'
			? Prisma.sql`AND "availableQty" <= 0`
			: stockStatus === 'low_stock'
				? Prisma.sql`AND "availableQty" > 0 AND "availableQty" <= ${resolvedLowStockThreshold}`
				: stockStatus === 'in_stock'
					? Prisma.sql`AND "availableQty" > 0`
					: Prisma.empty;

		let medicines;
		let total;

		if (wantFeatured) {
			// Avoid ORDER BY RANDOM() full-table sort on large catalogs.
			medicines = await prisma.$queryRaw(Prisma.sql`
				SELECT ${MEDICINE_LIST_SELECT} FROM "Medicine"
				WHERE "availableQty" > 0 AND "isActive" = true ${typeFilter}
				ORDER BY "updatedAt" DESC
				LIMIT ${limit}
			`);
			if (medicines.length < limit) {
				const remaining = limit - medicines.length;
				const extras = await prisma.$queryRaw(Prisma.sql`
					SELECT ${MEDICINE_LIST_SELECT} FROM "Medicine"
					WHERE "isActive" = true ${typeFilter}
					ORDER BY "brandName" ASC
					LIMIT ${remaining}
				`);
				const seen = new Set(medicines.map((row) => row.id));
				for (const row of extras) {
					if (!seen.has(row.id)) medicines.push(row);
				}
			}
			total = medicines.length;
		} else if (searchPattern) {
			const whereSql = Prisma.sql`
				("barcode" = ${search}
				OR "brandName" ILIKE ${searchPattern} ESCAPE '\\'
				OR "genericName" ILIKE ${searchPattern} ESCAPE '\\'
				OR "manufacturer" ILIKE ${searchPattern} ESCAPE '\\'
				OR "strength" ILIKE ${searchPattern} ESCAPE '\\')
				${activeFilter}
				${typeFilter}
				${stockFilter}
			`;
			const [countRow] = await prisma.$queryRaw(Prisma.sql`
				SELECT COUNT(*)::int AS "count" FROM "Medicine" WHERE ${whereSql}
			`);
			total = Number(countRow?.count || 0);
			medicines = await prisma.$queryRaw(Prisma.sql`
				SELECT ${MEDICINE_LIST_SELECT} FROM "Medicine"
				WHERE ${whereSql}
				ORDER BY
					CASE
						WHEN "barcode" = ${search} THEN -1,
						WHEN "brandName" ILIKE ${`${escapeIlikePattern(search)}%`} ESCAPE '\\' THEN 0
						WHEN "brandName" ILIKE ${searchPattern} ESCAPE '\\' THEN 1
						WHEN "genericName" ILIKE ${searchPattern} ESCAPE '\\' THEN 2
						ELSE 3
					END,
					"brandName" ASC, "genericName" ASC
				LIMIT ${limit} OFFSET ${offset}
			`);
		} else {
			const [countRow] = await prisma.$queryRaw(Prisma.sql`
				SELECT COUNT(*)::int AS "count" FROM "Medicine" WHERE TRUE ${activeFilter} ${typeFilter} ${stockFilter}
			`);
			total = Number(countRow?.count || 0);
			medicines = await prisma.$queryRaw(Prisma.sql`
				SELECT ${MEDICINE_LIST_SELECT} FROM "Medicine"
				WHERE TRUE ${activeFilter} ${typeFilter} ${stockFilter}
				ORDER BY "brandName" ASC, "genericName" ASC
				LIMIT ${limit} OFFSET ${offset}
			`);
		}

		const items = medicines.map((row) => mapMedicineRow(row));
		const totalPages = Math.max(1, Math.ceil(total / limit));
		res.json(serializeDatabaseValue({
			items,
			pagination: {
				page,
				limit,
				offset,
				total,
				totalPages,
			},
		}));
	} catch (error) {
		next(error);
	}
});

app.post('/api/stock/receipt/upload', requireAdmin, requireStockSchema, receiveReceipt, async (req, res, next) => {
	if (!req.file) return res.status(400).json({ error: 'A JPG, PNG, or PDF receipt is required' });
	const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
	try {
		const existing = await prisma.$queryRaw(Prisma.sql`SELECT "id", "status" FROM "StockReceipt" WHERE "fileHash" = ${fileHash}`);
		if (existing.length > 0) return res.status(409).json({ error: 'This receipt has already been uploaded', receiptId: existing[0].id, status: existing[0].status });
		const receiptId = crypto.randomUUID();
		await prisma.$executeRaw(Prisma.sql`
			INSERT INTO "StockReceipt" ("id", "fileName", "mimeType", "fileHash", "fileData", "status", "uploadedBy", "uploadedAt")
			VALUES (${receiptId}, ${req.file.originalname}, ${req.file.mimetype}, ${fileHash}, ${req.file.buffer}, 'PROCESSING', ${req.adminId || 'admin'}, NOW())
		`);
		res.status(201).json({ receiptId, status: 'PROCESSING', fileName: req.file.originalname });
	} catch (error) {
		next(error);
	}
});

const runReceiptProcessing = async (receiptId, { allowReadyPassthrough = true } = {}) => {
	if (receiptProcessingLocks.has(receiptId)) {
		const error = new Error('This receipt is already being processed. Please wait.');
		error.statusCode = 409;
		error.receiptStatus = 'PROCESSING';
		throw error;
	}

	const startedAt = Date.now();
	receiptProcessingLocks.add(receiptId);
	logReceiptProcessStep('request_received', startedAt, { receiptId });

	try {
		const retrieveStartedAt = Date.now();
		const receipts = await prisma.$queryRaw(Prisma.sql`
			SELECT "id", "fileName", "mimeType", "fileData", "status", "errorMessage"
			FROM "StockReceipt" WHERE "id" = ${receiptId}
		`);
		logReceiptProcessStep('receipt_retrieval', retrieveStartedAt, { receiptId, found: receipts.length > 0 });
		if (receipts.length === 0) {
			const error = new Error('Receipt not found');
			error.statusCode = 404;
			throw error;
		}

		const receipt = receipts[0];
		if (receipt.status === 'CONFIRMED') {
			const error = new Error('This receipt has already been confirmed');
			error.statusCode = 409;
			error.receiptStatus = 'CONFIRMED';
			throw error;
		}
		if (receipt.status === 'READY_FOR_REVIEW') {
			if (allowReadyPassthrough) {
				logReceiptProcessStep('already_ready', startedAt, { receiptId });
				return getReceiptDetails(receiptId);
			}
			const error = new Error('Receipt is already ready for review');
			error.statusCode = 409;
			error.receiptStatus = 'READY_FOR_REVIEW';
			throw error;
		}
		if (!['PROCESSING', 'FAILED'].includes(receipt.status)) {
			const error = new Error(`Receipt cannot be processed from status ${receipt.status}`);
			error.statusCode = 409;
			error.receiptStatus = receipt.status;
			throw error;
		}

		await prisma.$executeRaw(Prisma.sql`
			UPDATE "StockReceipt"
			SET "status" = 'PROCESSING', "errorMessage" = NULL
			WHERE "id" = ${receiptId} AND "status" IN ('PROCESSING', 'FAILED')
		`);
		logReceiptProcessStep('status_claimed', startedAt, { receiptId, previousStatus: receipt.status });

		const fileRetrieveStartedAt = Date.now();
		const fileData = receipt.fileData;
		const fileBuffer = Buffer.isBuffer(fileData) ? fileData : Buffer.from(fileData || []);
		logReceiptProcessStep('file_retrieval', fileRetrieveStartedAt, {
			receiptId,
			mimeType: receipt.mimeType,
			byteLength: fileBuffer.length,
		});
		if (!fileBuffer.length) {
			const adminMessage = await markReceiptFailed(receiptId, 'Could not read this receipt. Please upload a clearer JPG or PNG.');
			const error = new Error(adminMessage);
			error.statusCode = 422;
			error.receiptStatus = 'FAILED';
			throw error;
		}

		const typeDetectStartedAt = Date.now();
		const isPdf = receipt.mimeType === 'application/pdf';
		const isImage = receipt.mimeType === 'image/jpeg' || receipt.mimeType === 'image/png';
		logReceiptProcessStep('file_type_detection', typeDetectStartedAt, {
			receiptId,
			mimeType: receipt.mimeType,
			path: isPdf ? 'pdf' : isImage ? 'image_ocr' : 'unknown',
		});
		if (!isPdf && !isImage) {
			const adminMessage = await markReceiptFailed(receiptId, 'Could not read this receipt. Please upload a clearer JPG or PNG.');
			const error = new Error(adminMessage);
			error.statusCode = 422;
			error.receiptStatus = 'FAILED';
			throw error;
		}

		const ocrStartedAt = Date.now();
		const extracted = await extractReceiptData({
			buffer: fileBuffer,
			mimetype: receipt.mimeType,
			originalname: receipt.fileName,
		});
		const extractedItems = Array.isArray(extracted?.items) ? extracted.items : [];
		logReceiptProcessStep(isPdf ? 'pdf_parsing' : 'image_ocr_ai', ocrStartedAt, {
			receiptId,
			itemCount: extractedItems.length,
		});

		// OCR is extract-only: never match against the medicine catalog or modify stock.
		const dbUpdateStartedAt = Date.now();
		await prisma.$transaction(async (tx) => {
			await tx.$executeRaw(Prisma.sql`DELETE FROM "StockReceiptItem" WHERE "receiptId" = ${receiptId}`);
			for (const extractedItem of extractedItems) {
				const quantity = Number.isInteger(extractedItem.quantity) && extractedItem.quantity >= 0 ? extractedItem.quantity : null;
				const confidence = Number.isFinite(Number(extractedItem.confidence)) ? Math.min(Math.max(Number(extractedItem.confidence), 0), 1) : null;
				const productName = String(
					extractedItem.productName || extractedItem.medicine_name || '',
				).trim();
				const dosageForm = normalizeDosageForm(extractedItem.type || extractedItem.dosage_form);
				// "Unidentified item" used to be written as a placeholder name,
				// which then looked like real data to the catalog matcher. An
				// unreadable name stays empty and the line is held for review.
				const reviewReasons = Array.isArray(extractedItem.review_reasons)
					? extractedItem.review_reasons.filter((reason) => typeof reason === 'string' && reason.trim())
					: [];
				if (!productName && !reviewReasons.some((reason) => /product name/i.test(reason))) {
					reviewReasons.push('Product name is missing or unreadable');
				}
				const needsReview = extractedItem.needs_review === true
					|| extractedItem.needsReview === true
					|| reviewReasons.length > 0;
				await tx.$executeRaw(Prisma.sql`
					INSERT INTO "StockReceiptItem" (
						"id", "receiptId", "medicineName", "brandName", "genericName", "strength", "dosageForm",
						"manufacturer", "packSize", "quantity", "unitPrice", "totalPrice", "batchNumber", "expiryDate",
						"confidence", "needsReview", "reviewReasons", "matchStatus", "matchedMedicineId"
					) VALUES (
						${crypto.randomUUID()}, ${receiptId}, ${productName || null},
						${extractedItem.brand_name || null}, ${extractedItem.generic_name || null},
						${extractedItem.strength || null}, ${dosageForm}, ${extractedItem.manufacturer || null},
						${extractedItem.pack_size || null}, ${quantity},
						${Number.isFinite(Number(extractedItem.unit_price)) ? Number(extractedItem.unit_price) : null},
						${Number.isFinite(Number(extractedItem.total_price)) ? Number(extractedItem.total_price) : null},
						${extractedItem.batch_number || null}, ${extractedItem.expiry_date || null},
						${confidence ?? 0}, ${needsReview}, ${reviewReasons.length ? reviewReasons.join(' | ') : null},
						'UNMATCHED', NULL
					)
				`);
			}
			await tx.$executeRaw(Prisma.sql`
				UPDATE "StockReceipt"
				SET "status" = 'READY_FOR_REVIEW',
					"processedAt" = NOW(),
					"errorMessage" = NULL,
					"supplierName" = ${extracted.supplierName || null},
					"invoiceNumber" = ${extracted.invoiceNumber || null},
					"purchaseDate" = ${extracted.purchaseDate || null},
					"subtotal" = ${Number.isFinite(Number(extracted.subtotal)) ? Number(extracted.subtotal) : null},
					"discount" = ${Number.isFinite(Number(extracted.discount)) ? Number(extracted.discount) : null},
					"tax" = ${Number.isFinite(Number(extracted.tax)) ? Number(extracted.tax) : null},
					"total" = ${Number.isFinite(Number(extracted.total)) ? Number(extracted.total) : null}
				WHERE "id" = ${receiptId} AND "status" = 'PROCESSING'
			`);
		});
		logReceiptProcessStep('database_update', dbUpdateStartedAt, { receiptId, status: 'READY_FOR_REVIEW' });
		logReceiptProcessStep('final_response', startedAt, { receiptId, status: 'READY_FOR_REVIEW' });
		return getReceiptDetails(receiptId);
	} catch (error) {
		const alreadyFailed = error.receiptStatus === 'FAILED' && error.statusCode && error.statusCode !== 500;
		const shouldPersistFailure = !['CONFIRMED', 'READY_FOR_REVIEW'].includes(error.receiptStatus)
			&& error.statusCode !== 404
			&& error.statusCode !== 409;
		if (shouldPersistFailure && !alreadyFailed) {
			try {
				await markReceiptFailed(receiptId, error.message || 'Receipt processing failed. Please try again.');
				error.receiptStatus = 'FAILED';
			} catch (updateError) {
				console.error('Could not mark receipt processing failure:', updateError);
			}
		}
		if (!error.statusCode || error.statusCode === 500) {
			logReceiptProcessStep('failed', startedAt, {
				receiptId,
				statusCode: error.statusCode || 500,
				code: error.code || null,
			});
		}
		throw error;
	} finally {
		receiptProcessingLocks.delete(receiptId);
	}
};

const sendReceiptProcessError = (res, receiptId, error) => {
	const adminMessage = sanitizeReceiptErrorMessage(error.message || 'Receipt processing failed. Please try again.');
	const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
	const status = error.receiptStatus || (statusCode === 409 ? undefined : 'FAILED');
	if (statusCode >= 400 && statusCode < 600 && statusCode !== 500) {
		return res.status(statusCode).json({ error: adminMessage, receiptId, status });
	}
	console.error('Receipt process failed:', error.code || error.message || error);
	return res.status(500).json({ error: adminMessage, receiptId, status: 'FAILED' });
};

app.post('/api/stock/receipt/process', requireAdmin, requireStockSchema, rateLimit('receipt-process', MAX_RECEIPT_PROCESS_RETRIES, 60_000), async (req, res) => {
	const receiptId = typeof req.body?.receiptId === 'string' ? req.body.receiptId.trim() : '';
	if (!receiptId) return res.status(400).json({ error: 'receiptId is required' });
	try {
		res.json(await runReceiptProcessing(receiptId, { allowReadyPassthrough: true }));
	} catch (error) {
		return sendReceiptProcessError(res, receiptId, error);
	}
});

app.post('/api/stock/receipt/retry', requireAdmin, requireStockSchema, rateLimit('receipt-retry', MAX_RECEIPT_PROCESS_RETRIES, 60_000), async (req, res) => {
	const receiptId = typeof req.body?.receiptId === 'string' ? req.body.receiptId.trim() : '';
	if (!receiptId) return res.status(400).json({ error: 'receiptId is required' });
	try {
		const receipts = await prisma.$queryRaw(Prisma.sql`
			SELECT "id", "status" FROM "StockReceipt" WHERE "id" = ${receiptId}
		`);
		if (receipts.length === 0) return res.status(404).json({ error: 'Receipt not found' });
		const receipt = receipts[0];
		if (receipt.status === 'CONFIRMED') {
			return res.status(409).json({ error: 'Confirmed receipts cannot be reprocessed', receiptId, status: 'CONFIRMED' });
		}
		if (receipt.status !== 'FAILED') {
			return res.status(409).json({
				error: 'Only failed receipts can be retried',
				receiptId,
				status: receipt.status,
			});
		}
		res.json(await runReceiptProcessing(receiptId, { allowReadyPassthrough: false }));
	} catch (error) {
		return sendReceiptProcessError(res, receiptId, error);
	}
});

app.get('/api/stock/receipt/:id', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const receipt = await getReceiptDetails(req.params.id);
		if (!receipt) return res.status(404).json({ error: 'Receipt not found' });
		res.json(receipt);
	} catch (error) {
		next(error);
	}
});

app.post('/api/stock/receipt/confirm', requireAdmin, requirePurchasingSchema, async (req, res, next) => {
	const receiptId = typeof req.body?.receiptId === 'string' ? req.body.receiptId : '';
	const reviewItems = Array.isArray(req.body?.items) ? req.body.items : null;
	const receiptMeta = req.body?.receipt && typeof req.body.receipt === 'object' ? req.body.receipt : {};
	if (!receiptId || !reviewItems) return res.status(400).json({ error: 'receiptId and review items are required' });
	if (reviewItems.length === 0) return res.status(400).json({ error: 'At least one receipt item is required' });
	if (reviewItems.length > 100) return res.status(400).json({ error: 'A receipt cannot contain more than 100 items' });
	const itemIds = new Set();
	for (const item of reviewItems) {
		if (!item || typeof item.id !== 'string' || itemIds.has(item.id)) {
			return res.status(400).json({ error: 'Each confirmed item needs a unique id' });
		}
		itemIds.add(item.id);
		const quantity = Number(item.quantity);
		if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 1000000) {
			return res.status(400).json({ error: 'Each confirmed item needs a positive quantity' });
		}

	}

	try {
		const result = await prisma.$transaction(async (tx) => {
			const receipts = await tx.$queryRaw(Prisma.sql`SELECT "id", "status" FROM "StockReceipt" WHERE "id" = ${receiptId} FOR UPDATE`);
			if (receipts.length === 0) return { type: 'missing' };
			if (receipts[0].status === 'CONFIRMED') {
				const transactions = await tx.$queryRaw(Prisma.sql`SELECT "medicineId", "previousStock", "quantity", "newStock" FROM "StockTransaction" WHERE "receiptId" = ${receiptId} ORDER BY "createdAt" ASC`);
				return { type: 'already-confirmed', transactions };
			}
			if (receipts[0].status !== 'READY_FOR_REVIEW') return { type: 'not-ready' };

			const receiptItems = await tx.$queryRaw(Prisma.sql`
				SELECT "id", "medicineName", "quantity", "matchedMedicineId", "batchNumber", "expiryDate",
					"brandName", "genericName", "strength", "dosageForm", "manufacturer", "unitPrice", "totalPrice"
				FROM "StockReceiptItem" WHERE "receiptId" = ${receiptId} FOR UPDATE
			`);
			const receiptItemMap = new Map(receiptItems.map((item) => [item.id, item]));

			const missingExpiryRows = [];
			const validationErrors = [];
			const prepared = [];
			for (const reviewItem of reviewItems) {
				const receiptItem = receiptItemMap.get(reviewItem.id);
				if (!receiptItem) throw Object.assign(new Error('Receipt item does not belong to this receipt'), { statusCode: 400 });

				const productName = typeof reviewItem.medicineName === 'string' && reviewItem.medicineName.trim()
					? reviewItem.medicineName.trim()
					: (typeof reviewItem.productName === 'string' && reviewItem.productName.trim()
						? reviewItem.productName.trim()
						: receiptItem.medicineName);
				const dosageForm = normalizeDosageForm(reviewItem.dosageForm || reviewItem.type || receiptItem.dosageForm);
				const quantity = Number(reviewItem.quantity);
				const expiryRaw = reviewItem.expiryDate ?? receiptItem.expiryDate;
				const parsedExpiry = parseExpiryDate(expiryRaw);
				const unitPriceRaw = reviewItem.unitPrice ?? receiptItem.unitPrice;
				const unitPrice = unitPriceRaw === null || unitPriceRaw === undefined || unitPriceRaw === ''
					? null
					: Number(unitPriceRaw);
				const createNew = reviewItem.createNew === true;
				const selectedMedicineId = [reviewItem.medicineId, reviewItem.matchedMedicineId, receiptItem.matchedMedicineId]
					.find((value) => typeof value === 'string' && value.trim())?.trim() || null;
				if (!createNew && !selectedMedicineId) {
					validationErrors.push(`Select an existing medicine or choose Create new medicine for "${productName || 'item'}"`);
				}

				if (!productName) validationErrors.push('Product name is required for every item');
				if (!dosageForm) validationErrors.push(`Type/category is required for "${productName || 'item'}"`);
				if (!Number.isInteger(quantity) || quantity <= 0) validationErrors.push(`Invalid quantity for "${productName || 'item'}"`);
				if (unitPrice != null && (!Number.isFinite(unitPrice) || unitPrice < 0)) {
					validationErrors.push(`Invalid unit price for "${productName || 'item'}"`);
				}
				if (!parsedExpiry) {
					missingExpiryRows.push(productName || receiptItem.medicineName);
					continue;
				}

				prepared.push({
					reviewItem,
					receiptItem,
					productName,
					dosageForm,
					quantity,
					unitPrice,
					genericName: typeof reviewItem.genericName === 'string' ? reviewItem.genericName.trim() : (receiptItem.genericName || ''),
					manufacturer: typeof reviewItem.manufacturer === 'string' ? reviewItem.manufacturer.trim() : (receiptItem.manufacturer || ''),
					strength: typeof reviewItem.strength === 'string' ? reviewItem.strength.trim() : (receiptItem.strength || ''),
					batchNumber: normalizeBatchNumber(reviewItem.batchNumber ?? receiptItem.batchNumber),
					expiryDate: parsedExpiry,
					createNew,
					medicineId: selectedMedicineId,
					totalPrice: reviewItem.totalPrice != null && Number.isFinite(Number(reviewItem.totalPrice))
						? Number(reviewItem.totalPrice)
						: (unitPrice != null ? Number((quantity * unitPrice).toFixed(2)) : null),
				});
			}
			if (missingExpiryRows.length > 0) {
				throw Object.assign(
					new Error(`Expiry date is required before stock can be added. Missing for: ${missingExpiryRows.join(', ')}`),
					{ statusCode: 400, code: 'EXPIRY_REQUIRED' },
				);
			}
			if (validationErrors.length > 0) {
				throw Object.assign(new Error(validationErrors[0]), { statusCode: 400 });
			}

			const updated = [];
			const warningCutoff = new Date();
			warningCutoff.setUTCDate(warningCutoff.getUTCDate() + resolvedExpiryWarningDays);
			let expiringItemCount = 0;

			for (const preparedItem of prepared) {
				const {
					reviewItem, productName, dosageForm, quantity, unitPrice, genericName,
					manufacturer, strength, batchNumber, expiryDate, createNew, totalPrice,
				} = preparedItem;

				let medicineId = createNew ? null : preparedItem.medicineId;
				if (createNew) {
					medicineId = crypto.randomUUID();
					const sellingPrice = unitPrice != null ? unitPrice : 0;
					await tx.$executeRaw(Prisma.sql`
						INSERT INTO "Medicine" (
							"id", "brandName", "genericName", "manufacturer", "strength", "dosageForm",
							"description", "availableQty", "piece_price", "box_price", "isActive", "createdAt", "updatedAt"
						) VALUES (
							${medicineId}, ${productName}, ${genericName || ''}, ${manufacturer || ''}, ${strength || ''},
							${dosageForm}, NULL, 0, ${sellingPrice}, ${sellingPrice}, true, NOW(), NOW()
						)
					`);
				} else {
					const medicines = await tx.$queryRaw(Prisma.sql`
						SELECT "id", "availableQty", "isActive" FROM "Medicine" WHERE "id" = ${medicineId} FOR UPDATE
					`);
					if (medicines.length === 0) throw Object.assign(new Error('One selected medicine no longer exists'), { statusCode: 400 });
					if (medicines[0].isActive === false) throw Object.assign(new Error('One selected medicine is inactive and cannot receive stock'), { statusCode: 400 });
				}

				await seedLegacyStockBatchIfNeeded(tx, medicineId);
				const seeded = await tx.$queryRaw(Prisma.sql`SELECT "availableQty" FROM "Medicine" WHERE "id" = ${medicineId}`);
				const previousStock = Number(seeded[0].availableQty);
				const batch = await addToStockBatch(tx, {
					medicineId,
					batchNumber,
					expiryDate,
					quantityDelta: quantity,
					purchasePrice: unitPrice,
					sellingPrice: unitPrice,
				});
				const newStock = await recomputeMedicineQty(tx, medicineId);
				if (newStock > 2147483647) throw Object.assign(new Error('Stock quantity is too large'), { statusCode: 400 });

				const expiryStored = expiryDateToStorageString(expiryDate);
				await tx.$executeRaw(Prisma.sql`
					UPDATE "StockReceiptItem"
					SET "medicineName" = ${productName},
						"brandName" = ${productName},
						"genericName" = ${genericName || null},
						"strength" = ${strength || null},
						"dosageForm" = ${dosageForm},
						"manufacturer" = ${manufacturer || null},
						"quantity" = ${quantity},
						"unitPrice" = ${unitPrice},
						"totalPrice" = ${totalPrice},
						"matchedMedicineId" = ${medicineId},
						"matchStatus" = 'MATCHED',
						"batchNumber" = ${batchNumber},
						"expiryDate" = ${expiryStored}
					WHERE "id" = ${reviewItem.id}
				`);
				await writeStockTransaction(tx, {
					receiptId,
					medicineId,
					batchId: batch.id,
					transactionType: 'PURCHASE',
					quantity,
					previousStock,
					newStock,
					batchNumber,
					expiryDate,
					reason: 'Receipt confirmation',
					createdBy: req.adminId || 'admin',
				});
				if (expiryDate <= warningCutoff) expiringItemCount += 1;
				updated.push({
					medicineId,
					medicineName: productName,
					created: createNew,
					previousStock,
					quantityAdded: quantity,
					newStock,
					batchId: batch.id,
					batchNumber,
					expiryDate: expiryStored,
				});
			}

			const skipped = receiptItems.filter((item) => !itemIds.has(item.id)).map((item) => ({
				id: item.id,
				medicineName: item.medicineName,
				reason: 'Not included in confirmation',
			}));

			const supplierName = typeof receiptMeta.supplierName === 'string' ? receiptMeta.supplierName.trim() || null : undefined;
			let supplierId = null;
			if (supplierName) {
				const suppliers = await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Supplier" WHERE LOWER("name") = LOWER(${supplierName}) LIMIT 1 FOR UPDATE`);
				if (suppliers.length) supplierId = suppliers[0].id;
				else {
					supplierId = crypto.randomUUID();
					await tx.$executeRaw(Prisma.sql`INSERT INTO "Supplier" ("id", "name", "isActive", "createdAt", "updatedAt") VALUES (${supplierId}, ${supplierName}, true, NOW(), NOW())`);
				}
			}
			const invoiceNumber = typeof receiptMeta.invoiceNumber === 'string' ? receiptMeta.invoiceNumber.trim() || null : undefined;
			const purchaseDate = typeof receiptMeta.purchaseDate === 'string' ? receiptMeta.purchaseDate.trim() || null : undefined;
			const subtotal = receiptMeta.subtotal != null && Number.isFinite(Number(receiptMeta.subtotal)) ? Number(receiptMeta.subtotal) : undefined;
			const discount = receiptMeta.discount != null && Number.isFinite(Number(receiptMeta.discount)) ? Number(receiptMeta.discount) : undefined;
			const tax = receiptMeta.tax != null && Number.isFinite(Number(receiptMeta.tax)) ? Number(receiptMeta.tax) : undefined;
			const total = receiptMeta.total != null && Number.isFinite(Number(receiptMeta.total)) ? Number(receiptMeta.total) : undefined;

			await tx.$executeRaw(Prisma.sql`
				UPDATE "StockReceipt"
				SET "status" = 'CONFIRMED',
					"confirmedBy" = ${req.adminId || 'admin'},
					"confirmedAt" = NOW(),
					"fileData" = ${Buffer.alloc(0)},
					"supplierId" = COALESCE(${supplierId}, "supplierId"),
					"supplierName" = COALESCE(${supplierName ?? null}, "supplierName"),
					"invoiceNumber" = COALESCE(${invoiceNumber ?? null}, "invoiceNumber"),
					"purchaseDate" = COALESCE(${purchaseDate ?? null}, "purchaseDate"),
					"subtotal" = COALESCE(${subtotal ?? null}, "subtotal"),
					"discount" = COALESCE(${discount ?? null}, "discount"),
					"tax" = COALESCE(${tax ?? null}, "tax"),
					"total" = COALESCE(${total ?? null}, "total")
				WHERE "id" = ${receiptId}
			`);
			return { type: 'confirmed', updated, skipped, expiringItemCount };
		});
		if (result.type === 'missing') return res.status(404).json({ error: 'Receipt not found' });
		if (result.type === 'not-ready') return res.status(409).json({ error: 'Receipt is not ready for confirmation' });
		if (result.type === 'already-confirmed') {
			return res.json({
				status: 'CONFIRMED',
				alreadyConfirmed: true,
				updated: result.transactions.map((item) => ({
					medicineId: item.medicineId,
					previousStock: Number(item.previousStock),
					quantityAdded: Number(item.quantity),
					newStock: Number(item.newStock),
				})),
				skipped: [],
			});
		}
		res.json({ status: 'CONFIRMED', updated: result.updated, skipped: result.skipped, expiringItemCount: result.expiringItemCount });
	} catch (error) {
		if (error.statusCode === 400 || error.code === 'EXPIRY_REQUIRED' || error.message === 'One selected medicine no longer exists' || error.message === 'One selected medicine is inactive and cannot receive stock' || error.message === 'Receipt item does not belong to this receipt' || error.message === 'Stock quantity is too large' || error.message?.startsWith('Expiry date') || error.message?.includes('required')) {
			return res.status(400).json({ error: error.message, code: error.code || 'CONFIRMATION_VALIDATION_FAILED' });
		}
		next(error);
	}
});

app.patch('/api/admin/update-stock', requireAdmin, requireStockSchema, async (req, res, next) => {
	const { medicineId, availableQty, singlePiecePrice, fullBoxPrice, expiryDate, batchNumber, reason } = req.body || {};
	const parsedQty = Number(availableQty);
	const parsedPiecePrice = Number(singlePiecePrice);
	const parsedBoxPrice = Number(fullBoxPrice);

	if (!medicineId || !Number.isInteger(parsedQty) || parsedQty < 0
		|| !Number.isFinite(parsedPiecePrice) || parsedPiecePrice < 0
		|| !Number.isFinite(parsedBoxPrice) || parsedBoxPrice < 0) {
		return res.status(400).json({
			error: 'medicineId, availableQty, singlePiecePrice, and fullBoxPrice are required with non-negative values',
		});
	}

	try {
		const result = await prisma.$transaction(async (tx) => {
			const medicines = await tx.$queryRaw(Prisma.sql`
				SELECT "id", "availableQty", "piece_price", "box_price", "brandName", "genericName", "manufacturer", "strength", "createdAt", "updatedAt"
				FROM "Medicine" WHERE "id" = ${String(medicineId)} FOR UPDATE
			`);
			if (medicines.length === 0) return { type: 'missing' };
			await seedLegacyStockBatchIfNeeded(tx, String(medicineId));
			const refreshed = await tx.$queryRaw(Prisma.sql`
				SELECT "id", "availableQty", "piece_price", "box_price", "brandName", "genericName", "manufacturer", "strength", "createdAt", "updatedAt"
				FROM "Medicine" WHERE "id" = ${String(medicineId)}
			`);
			const medicine = refreshed[0];
			const previousStock = Number(medicine.availableQty);
			const qtyDelta = parsedQty - previousStock;
			let parsedExpiry = null;

			if (qtyDelta > 0) {
				parsedExpiry = parseExpiryDate(expiryDate);
				if (!parsedExpiry) {
					throw Object.assign(new Error('expiryDate is required when increasing availableQty'), { statusCode: 400 });
				}
				await addToStockBatch(tx, {
					medicineId: String(medicineId),
					batchNumber: normalizeBatchNumber(batchNumber),
					expiryDate: parsedExpiry,
					quantityDelta: qtyDelta,
				});
			} else if (qtyDelta < 0) {
				parsedExpiry = parseExpiryDate(expiryDate);
				const normalizedBatch = normalizeBatchNumber(batchNumber);
				if (normalizedBatch || parsedExpiry) {
					const batch = await findStockBatch(tx, String(medicineId), normalizedBatch, parsedExpiry);
					if (!batch || Number(batch.quantity) < Math.abs(qtyDelta)) {
						throw Object.assign(new Error('Not enough quantity on the specified batch to reduce stock'), { statusCode: 400 });
					}
					await tx.$executeRaw(Prisma.sql`
						UPDATE "StockBatch" SET "quantity" = ${Number(batch.quantity) + qtyDelta}, "updatedAt" = NOW() WHERE "id" = ${batch.id}
					`);
				} else {
					await reduceStockAcrossBatches(tx, String(medicineId), Math.abs(qtyDelta));
				}
			}

			if (qtyDelta !== 0) {
				const newStock = await recomputeMedicineQty(tx, String(medicineId));
				await writeStockTransaction(tx, {
					medicineId: String(medicineId),
					transactionType: 'MANUAL_ADJUSTMENT',
					quantity: Math.abs(qtyDelta),
					previousStock,
					newStock,
					batchNumber: normalizeBatchNumber(batchNumber),
					expiryDate: parsedExpiry,
					reason: typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : 'Legacy update-stock',
					createdBy: req.adminId || 'admin',
				});
			}

			// Schema is controlled by Prisma — piece_price / box_price always exist. No information_schema probe.
			const updatedRows = await tx.$queryRaw(Prisma.sql`
				UPDATE "Medicine"
				SET "piece_price" = ${parsedPiecePrice}, "box_price" = ${parsedBoxPrice}, "updatedAt" = NOW()
				WHERE "id" = ${String(medicineId)}
				RETURNING "id", "availableQty", "piece_price", "box_price", "brandName", "genericName", "manufacturer", "strength", "createdAt", "updatedAt"
			`);
			return { type: 'ok', medicine: updatedRows[0], pricesSaved: true };
		});

		if (result.type === 'missing') return res.status(404).json({ error: 'Medicine not found' });
		const medicine = result.medicine;
		res.json(serializeDatabaseValue({
			...mapMedicineRow(medicine),
			pricesSaved: result.pricesSaved,
		}));
	} catch (error) {
		if (error.statusCode === 400) return res.status(400).json({ error: error.message });
		if (error.code === 'P2025') return res.status(404).json({ error: 'Medicine not found' });
		next(error);
	}
});

app.post('/api/admin/stock/adjust', requireAdmin, requireStockSchema, async (req, res, next) => {
	const medicineId = typeof req.body?.medicineId === 'string' ? req.body.medicineId : '';
	const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
	const hasAbsolute = req.body?.absoluteQty !== undefined && req.body?.absoluteQty !== null && req.body?.absoluteQty !== '';
	const hasDelta = req.body?.delta !== undefined && req.body?.delta !== null && req.body?.delta !== '';
	const absoluteQty = hasAbsolute ? Number(req.body.absoluteQty) : null;
	const delta = hasDelta ? Number(req.body.delta) : null;
	const batchNumber = normalizeBatchNumber(req.body?.batchNumber);
	const batchId = typeof req.body?.batchId === 'string' ? req.body.batchId : null;
	const parsedExpiry = parseExpiryDate(req.body?.expiryDate);

	if (!medicineId) return res.status(400).json({ error: 'medicineId is required' });
	if (!reason || reason.length > 200) return res.status(400).json({ error: 'reason is required (max 200 characters)' });
	if (hasAbsolute === hasDelta) return res.status(400).json({ error: 'Provide exactly one of absoluteQty or delta' });
	if (hasAbsolute && (!Number.isInteger(absoluteQty) || absoluteQty < 0)) {
		return res.status(400).json({ error: 'absoluteQty must be a non-negative integer' });
	}
	if (hasDelta && (!Number.isInteger(delta) || delta === 0)) {
		return res.status(400).json({ error: 'delta must be a non-zero integer' });
	}

	try {
		const result = await prisma.$transaction(async (tx) => {
			const medicines = await tx.$queryRaw(Prisma.sql`SELECT * FROM "Medicine" WHERE "id" = ${medicineId} FOR UPDATE`);
			if (medicines.length === 0) return { type: 'missing' };
			await seedLegacyStockBatchIfNeeded(tx, medicineId);
			const refreshed = await tx.$queryRaw(Prisma.sql`SELECT * FROM "Medicine" WHERE "id" = ${medicineId}`);
			const previousStock = Number(refreshed[0].availableQty);
			const targetDelta = hasAbsolute ? absoluteQty - previousStock : delta;
			if (targetDelta === 0) return { type: 'noop', medicine: refreshed[0], previousStock, newStock: previousStock };

			if (targetDelta > 0 && !parsedExpiry) {
				throw Object.assign(new Error('expiryDate is required when adding stock'), { statusCode: 400 });
			}

			if (batchId) {
				const batches = await tx.$queryRaw(Prisma.sql`SELECT * FROM "StockBatch" WHERE "id" = ${batchId} AND "medicineId" = ${medicineId} FOR UPDATE`);
				if (batches.length === 0) throw Object.assign(new Error('Batch not found for this medicine'), { statusCode: 404 });
				const batch = batches[0];
				const nextQty = Number(batch.quantity) + targetDelta;
				if (nextQty < 0) throw Object.assign(new Error('Batch quantity cannot go below zero'), { statusCode: 400 });
				if (targetDelta > 0 && !parseExpiryDate(batch.expiryDate) && !parsedExpiry) {
					throw Object.assign(new Error('expiryDate is required when adding stock'), { statusCode: 400 });
				}
				await tx.$executeRaw(Prisma.sql`
					UPDATE "StockBatch"
					SET "quantity" = ${nextQty},
						"expiryDate" = ${parsedExpiry || batch.expiryDate},
						"batchNumber" = ${batchNumber ?? batch.batchNumber},
						"updatedAt" = NOW()
					WHERE "id" = ${batch.id}
				`);
			} else if (targetDelta > 0) {
				await addToStockBatch(tx, {
					medicineId,
					batchNumber,
					expiryDate: parsedExpiry,
					quantityDelta: targetDelta,
				});
			} else if (batchNumber || parsedExpiry) {
				const batch = await findStockBatch(tx, medicineId, batchNumber, parsedExpiry);
				if (!batch || Number(batch.quantity) < Math.abs(targetDelta)) {
					throw Object.assign(new Error('Not enough quantity on the specified batch'), { statusCode: 400 });
				}
				await tx.$executeRaw(Prisma.sql`
					UPDATE "StockBatch" SET "quantity" = ${Number(batch.quantity) + targetDelta}, "updatedAt" = NOW() WHERE "id" = ${batch.id}
				`);
			} else {
				await reduceStockAcrossBatches(tx, medicineId, Math.abs(targetDelta));
			}

			const newStock = await recomputeMedicineQty(tx, medicineId);
			await writeStockTransaction(tx, {
				medicineId,
				transactionType: 'MANUAL_ADJUSTMENT',
				quantity: Math.abs(targetDelta),
				previousStock,
				newStock,
				batchNumber,
				expiryDate: parsedExpiry,
				reason,
				createdBy: req.adminId || 'admin',
			});
			const updated = await tx.$queryRaw(Prisma.sql`SELECT * FROM "Medicine" WHERE "id" = ${medicineId}`);
			return { type: 'ok', medicine: updated[0], previousStock, newStock, delta: targetDelta };
		});

		if (result.type === 'missing') return res.status(404).json({ error: 'Medicine not found' });
		res.json(serializeDatabaseValue({
			...result.medicine,
			singlePiecePrice: Number(result.medicine.piece_price ?? result.medicine.singlePiecePrice ?? 0),
			fullBoxPrice: Number(result.medicine.box_price ?? result.medicine.fullBoxPrice ?? 0),
			previousStock: result.previousStock,
			newStock: result.newStock,
			delta: result.delta || 0,
		}));
	} catch (error) {
		if (error.statusCode === 400 || error.statusCode === 404) return res.status(error.statusCode).json({ error: error.message });
		next(error);
	}
});

app.get('/api/admin/dashboard', requireAdmin, requireStockSchema, async (_req, res, next) => {
	try {
		const today = new Date();
		const warningDate = new Date(today);
		warningDate.setUTCDate(warningDate.getUTCDate() + resolvedExpiryWarningDays);

		const [
			[medicineCount],
			[lowStock],
			[expiringSoon],
			[expired],
			[pendingReceipts],
			recentTransactions,
		] = await Promise.all([
			prisma.$queryRaw(Prisma.sql`SELECT COUNT(*)::int AS "count" FROM "Medicine"`),
			prisma.$queryRaw(Prisma.sql`
				SELECT COUNT(*)::int AS "count" FROM "Medicine" WHERE "availableQty" <= ${resolvedLowStockThreshold}
			`),
			prisma.$queryRaw(Prisma.sql`
				SELECT COUNT(*)::int AS "count" FROM "StockBatch"
				WHERE "quantity" > 0 AND "expiryDate" IS NOT NULL
					AND "expiryDate" >= ${today} AND "expiryDate" <= ${warningDate}
			`),
			prisma.$queryRaw(Prisma.sql`
				SELECT COUNT(*)::int AS "count" FROM "StockBatch"
				WHERE "quantity" > 0 AND "expiryDate" IS NOT NULL AND "expiryDate" < ${today}
			`),
			prisma.$queryRaw(Prisma.sql`
				SELECT COUNT(*)::int AS "count" FROM "StockReceipt"
				WHERE "status" IN ('PROCESSING', 'READY_FOR_REVIEW', 'FAILED')
			`),
			prisma.$queryRaw(Prisma.sql`
				SELECT t."id", t."medicineId", t."transactionType", t."quantity", t."previousStock", t."newStock",
					t."batchNumber", t."expiryDate", t."reason", t."createdBy", t."createdAt",
					m."brandName", m."strength"
				FROM "StockTransaction" t
				LEFT JOIN "Medicine" m ON m."id" = t."medicineId"
				ORDER BY t."createdAt" DESC
				LIMIT 10
			`),
		]);

		res.json(serializeDatabaseValue({
			totalMedicines: Number(medicineCount.count || 0),
			lowStockCount: Number(lowStock.count || 0),
			expiringSoonCount: Number(expiringSoon.count || 0),
			expiredCount: Number(expired.count || 0),
			pendingReceipts: Number(pendingReceipts.count || 0),
			lowStockThreshold: resolvedLowStockThreshold,
			expiryWarningDays: resolvedExpiryWarningDays,
			recentTransactions,
		}));
	} catch (error) {
		next(error);
	}
});

app.get('/api/admin/stock/low', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const thresholdRaw = Number.parseInt(req.query.threshold, 10);
		const threshold = Number.isInteger(thresholdRaw) && thresholdRaw >= 0 ? thresholdRaw : resolvedLowStockThreshold;
		const { limit, offset } = parseLimitOffset(req.query, 50, 200);
		const rows = await prisma.$queryRaw(Prisma.sql`
			SELECT ${MEDICINE_LIST_SELECT} FROM "Medicine"
			WHERE "availableQty" <= ${threshold}
			ORDER BY "availableQty" ASC, "brandName" ASC
			LIMIT ${limit} OFFSET ${offset}
		`);
		res.json(serializeDatabaseValue(rows.map(mapMedicineRow)));
	} catch (error) {
		next(error);
	}
});

app.get('/api/admin/stock/expiring', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const daysRaw = Number.parseInt(req.query.days, 10);
		const days = Number.isInteger(daysRaw) && daysRaw > 0 ? daysRaw : resolvedExpiryWarningDays;
		const includeExpired = req.query.includeExpired !== 'false';
		const { limit, offset } = parseLimitOffset(req.query, 50, 200);
		const today = new Date();
		const warningDate = new Date(today);
		warningDate.setUTCDate(warningDate.getUTCDate() + days);

		const rows = includeExpired
			? await prisma.$queryRaw(Prisma.sql`
				SELECT b.*, m."brandName", m."genericName", m."strength", m."availableQty"
				FROM "StockBatch" b
				JOIN "Medicine" m ON m."id" = b."medicineId"
				WHERE b."quantity" > 0 AND b."expiryDate" IS NOT NULL AND b."expiryDate" <= ${warningDate}
				ORDER BY b."expiryDate" ASC
				LIMIT ${limit} OFFSET ${offset}
			`)
			: await prisma.$queryRaw(Prisma.sql`
				SELECT b.*, m."brandName", m."genericName", m."strength", m."availableQty"
				FROM "StockBatch" b
				JOIN "Medicine" m ON m."id" = b."medicineId"
				WHERE b."quantity" > 0 AND b."expiryDate" IS NOT NULL
					AND b."expiryDate" >= ${today} AND b."expiryDate" <= ${warningDate}
				ORDER BY b."expiryDate" ASC
				LIMIT ${limit} OFFSET ${offset}
			`);
		res.json(serializeDatabaseValue(rows));
	} catch (error) {
		next(error);
	}
});

app.get('/api/admin/batches', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const medicineId = typeof req.query.medicineId === 'string' ? req.query.medicineId : '';
		if (!medicineId) return res.status(400).json({ error: 'medicineId is required' });
		const rows = await prisma.$queryRaw(Prisma.sql`
			SELECT b.*, m."brandName", m."strength"
			FROM "StockBatch" b
			JOIN "Medicine" m ON m."id" = b."medicineId"
			WHERE b."medicineId" = ${medicineId}
			ORDER BY b."expiryDate" ASC NULLS LAST, b."createdAt" ASC
		`);
		res.json(serializeDatabaseValue(rows));
	} catch (error) {
		next(error);
	}
});

app.patch('/api/admin/batches/:id', requireAdmin, requireStockSchema, async (req, res, next) => {
	const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
	if (!reason || reason.length > 200) return res.status(400).json({ error: 'reason is required (max 200 characters)' });
	const hasQuantity = req.body?.quantity !== undefined && req.body?.quantity !== null && req.body?.quantity !== '';
	const quantity = hasQuantity ? Number(req.body.quantity) : null;
	const batchNumber = req.body?.batchNumber !== undefined ? normalizeBatchNumber(req.body.batchNumber) : undefined;
	const parsedExpiry = req.body?.expiryDate !== undefined ? parseExpiryDate(req.body.expiryDate) : undefined;
	if (hasQuantity && (!Number.isInteger(quantity) || quantity < 0)) {
		return res.status(400).json({ error: 'quantity must be a non-negative integer' });
	}
	if (req.body?.expiryDate !== undefined && req.body?.expiryDate !== null && req.body?.expiryDate !== '' && !parsedExpiry) {
		return res.status(400).json({ error: 'expiryDate is invalid' });
	}

	try {
		const result = await prisma.$transaction(async (tx) => {
			const batches = await tx.$queryRaw(Prisma.sql`SELECT * FROM "StockBatch" WHERE "id" = ${String(req.params.id)} FOR UPDATE`);
			if (batches.length === 0) return { type: 'missing' };
			const batch = batches[0];
			const nextQuantity = hasQuantity ? quantity : Number(batch.quantity);
			const qtyDelta = nextQuantity - Number(batch.quantity);
			const nextExpiry = parsedExpiry !== undefined ? parsedExpiry : batch.expiryDate;
			if (qtyDelta > 0 && !parseExpiryDate(nextExpiry)) {
				throw Object.assign(new Error('expiryDate is required when increasing batch quantity'), { statusCode: 400 });
			}
			const nextBatchNumber = batchNumber !== undefined ? batchNumber : batch.batchNumber;
			await tx.$executeRaw(Prisma.sql`
				UPDATE "StockBatch"
				SET "quantity" = ${nextQuantity},
					"expiryDate" = ${nextExpiry},
					"batchNumber" = ${nextBatchNumber},
					"updatedAt" = NOW()
				WHERE "id" = ${batch.id}
			`);
			const medicines = await tx.$queryRaw(Prisma.sql`SELECT "availableQty" FROM "Medicine" WHERE "id" = ${batch.medicineId} FOR UPDATE`);
			const previousStock = Number(medicines[0]?.availableQty || 0);
			const newStock = await recomputeMedicineQty(tx, batch.medicineId);
			if (qtyDelta !== 0) {
				await writeStockTransaction(tx, {
					medicineId: batch.medicineId,
					transactionType: 'MANUAL_ADJUSTMENT',
					quantity: Math.abs(qtyDelta),
					previousStock,
					newStock,
					batchNumber: nextBatchNumber,
					expiryDate: nextExpiry,
					reason,
					createdBy: req.adminId || 'admin',
				});
			}
			const updated = await tx.$queryRaw(Prisma.sql`SELECT * FROM "StockBatch" WHERE "id" = ${batch.id}`);
			return { type: 'ok', batch: updated[0], previousStock, newStock };
		});
		if (result.type === 'missing') return res.status(404).json({ error: 'Batch not found' });
		res.json(serializeDatabaseValue(result));
	} catch (error) {
		if (error.statusCode === 400) return res.status(400).json({ error: error.message });
		next(error);
	}
});

app.get('/api/admin/stock/transactions', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const { limit, offset } = parseLimitOffset(req.query, 50, 200);
		const medicineId = typeof req.query.medicineId === 'string' && req.query.medicineId ? req.query.medicineId : null;
		const transactionType = typeof req.query.type === 'string' && req.query.type.trim()
			? req.query.type.trim().toUpperCase()
			: null;
		const from = parseExpiryDate(req.query.from) || (typeof req.query.from === 'string' && req.query.from ? new Date(req.query.from) : null);
		const to = parseExpiryDate(req.query.to) || (typeof req.query.to === 'string' && req.query.to ? new Date(req.query.to) : null);
		const fromDate = from && !Number.isNaN(from.getTime()) ? from : null;
		let toDate = to && !Number.isNaN(to.getTime()) ? to : null;
		if (toDate && typeof req.query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to.trim())) {
			toDate = new Date(toDate);
			toDate.setUTCHours(23, 59, 59, 999);
		}

		const conditions = [];
		if (medicineId) conditions.push(Prisma.sql`t."medicineId" = ${medicineId}`);
		if (transactionType) conditions.push(Prisma.sql`t."transactionType" = ${transactionType}`);
		if (fromDate) conditions.push(Prisma.sql`t."createdAt" >= ${fromDate}`);
		if (toDate) conditions.push(Prisma.sql`t."createdAt" <= ${toDate}`);
		const whereSql = conditions.length > 0
			? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
			: Prisma.empty;

		const rows = await prisma.$queryRaw(Prisma.sql`
			SELECT t.*, m."brandName", m."strength" FROM "StockTransaction" t
			LEFT JOIN "Medicine" m ON m."id" = t."medicineId"
			${whereSql}
			ORDER BY t."createdAt" DESC LIMIT ${limit} OFFSET ${offset}
		`);
		res.json(serializeDatabaseValue(rows));
	} catch (error) {
		next(error);
	}
});

app.get('/api/admin/receipts', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const { limit, offset } = parseLimitOffset(req.query, 50, 200);
		const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim().toUpperCase() : null;
		const rows = status
			? await prisma.$queryRaw(Prisma.sql`
				SELECT "id", "fileName", "mimeType", "fileHash", "status", "uploadedBy", "uploadedAt", "processedAt",
					"confirmedBy", "confirmedAt", "errorMessage",
					"supplierName", "invoiceNumber", "purchaseDate", "subtotal", "discount", "tax", "total"
				FROM "StockReceipt" WHERE "status" = ${status}
				ORDER BY "uploadedAt" DESC LIMIT ${limit} OFFSET ${offset}
			`)
			: await prisma.$queryRaw(Prisma.sql`
				SELECT "id", "fileName", "mimeType", "fileHash", "status", "uploadedBy", "uploadedAt", "processedAt",
					"confirmedBy", "confirmedAt", "errorMessage",
					"supplierName", "invoiceNumber", "purchaseDate", "subtotal", "discount", "tax", "total"
				FROM "StockReceipt"
				ORDER BY "uploadedAt" DESC LIMIT ${limit} OFFSET ${offset}
			`);
		res.json(serializeDatabaseValue(rows));
	} catch (error) {
		next(error);
	}
});

/**
 * Delete a non-confirmed receipt.
 * File bytes live in StockReceipt.fileData (no external blob). Cascade removes items.
 * CONFIRMED receipts are retained for audit/history (StockTransaction FK is RESTRICT).
 */
app.delete('/api/admin/receipts/:id', requireAdmin, requireStockSchema, async (req, res, next) => {
	const receiptId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
	if (!receiptId) return res.status(400).json({ error: 'Receipt id is required' });
	if (receiptProcessingLocks.has(receiptId)) {
		return res.status(409).json({ error: 'This receipt is being processed and cannot be deleted right now.', receiptId });
	}
	try {
		const receipts = await prisma.$queryRaw(Prisma.sql`
			SELECT "id", "fileName", "status" FROM "StockReceipt" WHERE "id" = ${receiptId}
		`);
		if (receipts.length === 0) {
			return res.status(404).json({ error: 'Receipt not found or already deleted' });
		}
		const receipt = receipts[0];
		if (receipt.status === 'CONFIRMED') {
			return res.status(409).json({
				error: 'Confirmed receipts are retained for audit/history and cannot be deleted.',
				receiptId,
				status: 'CONFIRMED',
			});
		}

		// fileData is stored in-row; deleting the row removes the uploaded bytes.
		await prisma.$executeRaw(Prisma.sql`DELETE FROM "StockReceipt" WHERE "id" = ${receiptId} AND "status" <> 'CONFIRMED'`);
		const stillThere = await prisma.$queryRaw(Prisma.sql`SELECT "id" FROM "StockReceipt" WHERE "id" = ${receiptId}`);
		if (stillThere.length > 0) {
			return res.status(409).json({ error: 'Receipt could not be deleted. It may have been confirmed.', receiptId });
		}
		res.json({
			ok: true,
			deleted: true,
			receiptId,
			fileName: receipt.fileName,
			previousStatus: receipt.status,
		});
	} catch (error) {
		next(error);
	}
});

app.post('/api/admin/medicines', requireAdmin, requireStockSchema, async (req, res, next) => {
	const brandName = typeof req.body?.brandName === 'string' ? req.body.brandName.trim() : '';
	const genericName = typeof req.body?.genericName === 'string' ? req.body.genericName.trim() : '';
	const manufacturer = typeof req.body?.manufacturer === 'string' ? req.body.manufacturer.trim() : '';
	const strength = typeof req.body?.strength === 'string' ? req.body.strength.trim() : '';
	const dosageForm = normalizeDosageForm(req.body?.dosageForm || req.body?.type || req.body?.category) || 'Other';
	const description = typeof req.body?.description === 'string' ? req.body.description.trim() || null : null;
	const barcode = typeof req.body?.barcode === 'string' ? req.body.barcode.trim().slice(0, 80) || null : null;
	const singlePiecePrice = req.body?.singlePiecePrice === undefined
		? (req.body?.sellingPrice === undefined ? 0 : Number(req.body.sellingPrice))
		: Number(req.body.singlePiecePrice);
	const fullBoxPrice = req.body?.fullBoxPrice === undefined ? singlePiecePrice : Number(req.body.fullBoxPrice);
	const purchasePrice = req.body?.purchasePrice === undefined || req.body?.purchasePrice === ''
		? null
		: Number(req.body.purchasePrice);
	const hasInitialQty = req.body?.availableQty !== undefined && req.body?.availableQty !== null && req.body?.availableQty !== '';
	const availableQty = hasInitialQty ? Number(req.body.availableQty) : 0;
	const batchNumber = normalizeBatchNumber(req.body?.batchNumber);
	const parsedExpiry = parseExpiryDate(req.body?.expiryDate);
	const forceCreate = req.body?.forceCreate === true;
	const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
		? req.body.reason.trim().slice(0, 200)
		: 'Initial stock on create';

	if (!brandName) {
		return res.status(400).json({ error: 'Medicine/brand name is required' });
	}
	if (!normalizeDosageForm(dosageForm)) {
		return res.status(400).json({ error: 'Type/category is required', allowed: DOSAGE_FORMS });
	}
	if (!Number.isFinite(singlePiecePrice) || singlePiecePrice < 0 || !Number.isFinite(fullBoxPrice) || fullBoxPrice < 0) {
		return res.status(400).json({ error: 'Prices must be non-negative numbers' });
	}
	if (purchasePrice != null && (!Number.isFinite(purchasePrice) || purchasePrice < 0)) {
		return res.status(400).json({ error: 'Purchase price must be a non-negative number' });
	}
	if (!Number.isInteger(availableQty) || availableQty < 0) {
		return res.status(400).json({ error: 'availableQty must be a non-negative integer' });
	}
	if (availableQty > 0 && !parsedExpiry) {
		return res.status(400).json({ error: 'Expiry date is required when adding initial stock' });
	}

	try {
		if (!forceCreate) {
			const similar = await findSimilarMedicines({
				brandName,
				genericName,
				strength,
				manufacturer,
				dosageForm,
			});
			if (similar.length > 0) {
				return res.status(409).json({
					error: 'SIMILAR_MEDICINE_EXISTS',
					message: 'Similar medicine already exists',
					similar: similar.map((row) => mapMedicineRow(row)),
				});
			}
		}

		const medicine = await prisma.$transaction(async (tx) => {
			const id = crypto.randomUUID();
			if (barcode) {
				const duplicate = await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Medicine" WHERE "barcode" = ${barcode} LIMIT 1`);
				if (duplicate.length) throw Object.assign(new Error('This barcode is already assigned to another medicine.'), { statusCode: 409 });
			}
			const rows = await tx.$queryRaw(Prisma.sql`
				INSERT INTO "Medicine" (
					"id", "brandName", "genericName", "manufacturer", "strength", "dosageForm", "description", "barcode",
					"availableQty", "piece_price", "box_price", "isActive", "createdAt", "updatedAt"
				) VALUES (
					${id}, ${brandName}, ${genericName || ''}, ${manufacturer || ''}, ${strength || ''}, ${dosageForm},
					${description}, ${barcode}, 0, ${singlePiecePrice}, ${fullBoxPrice}, true, NOW(), NOW()
				)
				RETURNING *
			`);
			let created = rows[0];
			if (availableQty > 0) {
				const batch = await addToStockBatch(tx, {
					medicineId: id,
					batchNumber,
					expiryDate: parsedExpiry,
					quantityDelta: availableQty,
					purchasePrice,
					sellingPrice: singlePiecePrice,
				});
				const newStock = await recomputeMedicineQty(tx, id);
				await writeStockTransaction(tx, {
					medicineId: id,
					batchId: batch.id,
					transactionType: 'ADJUSTMENT',
					quantity: availableQty,
					previousStock: 0,
					newStock,
					batchNumber,
					expiryDate: parsedExpiry,
					reason,
					createdBy: req.adminId || 'admin',
				});
				const refreshed = await tx.$queryRaw(Prisma.sql`SELECT * FROM "Medicine" WHERE "id" = ${id}`);
				created = refreshed[0];
			}
			return created;
		});

		res.status(201).json(serializeDatabaseValue(mapMedicineRow(medicine)));
	} catch (error) {
		if (error.statusCode === 400) return res.status(400).json({ error: error.message });
		if (error.statusCode === 409 || error.code === '23505') return res.status(409).json({ error: error.message || 'This barcode is already assigned to another medicine.' });
		next(error);
	}
});

app.get('/api/admin/medicines/similar', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const similar = await findSimilarMedicines({
			brandName: req.query.brandName,
			genericName: req.query.genericName,
			strength: req.query.strength,
			manufacturer: req.query.manufacturer,
			dosageForm: req.query.dosageForm || req.query.type,
		});
		res.json(serializeDatabaseValue({
			message: similar.length > 0 ? 'Similar medicine already exists' : 'No similar medicines found',
			similar: similar.map((row) => mapMedicineRow(row)),
		}));
	} catch (error) {
		next(error);
	}
});

app.patch('/api/admin/medicines/:id', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const medicines = await prisma.$queryRaw(Prisma.sql`SELECT * FROM "Medicine" WHERE "id" = ${String(req.params.id)}`);
		if (medicines.length === 0) return res.status(404).json({ error: 'Medicine not found' });
		const current = medicines[0];
		const brandName = typeof req.body?.brandName === 'string' ? req.body.brandName.trim() : current.brandName;
		const genericName = typeof req.body?.genericName === 'string' ? req.body.genericName.trim() : current.genericName;
		const manufacturer = typeof req.body?.manufacturer === 'string' ? req.body.manufacturer.trim() : current.manufacturer;
		const strength = typeof req.body?.strength === 'string' ? req.body.strength.trim() : current.strength;
		const dosageForm = normalizeDosageForm(req.body?.dosageForm || req.body?.type || req.body?.category) || current.dosageForm || 'Other';
		const description = typeof req.body?.description === 'string'
			? (req.body.description.trim() || null)
			: current.description;
		const barcode = typeof req.body?.barcode === 'string' ? req.body.barcode.trim().slice(0, 80) || null : current.barcode || null;
		const isActive = typeof req.body?.isActive === 'boolean' ? req.body.isActive : current.isActive !== false;
		const singlePiecePrice = req.body?.singlePiecePrice !== undefined
			? Number(req.body.singlePiecePrice)
			: (req.body?.sellingPrice !== undefined ? Number(req.body.sellingPrice) : Number(current.piece_price ?? current.singlePiecePrice ?? 0));
		const fullBoxPrice = req.body?.fullBoxPrice !== undefined ? Number(req.body.fullBoxPrice) : Number(current.box_price ?? current.fullBoxPrice ?? 0);
		if (!brandName) {
			return res.status(400).json({ error: 'Medicine/brand name is required' });
		}
		if (!normalizeDosageForm(dosageForm)) {
			return res.status(400).json({ error: 'Type/category is required', allowed: DOSAGE_FORMS });
		}
		if (!Number.isFinite(singlePiecePrice) || singlePiecePrice < 0 || !Number.isFinite(fullBoxPrice) || fullBoxPrice < 0) {
			return res.status(400).json({ error: 'Prices must be non-negative numbers' });
		}
		if (barcode) {
			const duplicate = await prisma.$queryRaw(Prisma.sql`SELECT "id" FROM "Medicine" WHERE "barcode" = ${barcode} AND "id" <> ${String(req.params.id)} LIMIT 1`);
			if (duplicate.length) return res.status(409).json({ error: 'This barcode is already assigned to another medicine.' });
		}
		const rows = await prisma.$queryRaw(Prisma.sql`
			UPDATE "Medicine"
			SET "brandName" = ${brandName}, "genericName" = ${genericName || ''}, "manufacturer" = ${manufacturer || ''},
				"strength" = ${strength || ''}, "dosageForm" = ${dosageForm}, "description" = ${description}, "barcode" = ${barcode},
				"isActive" = ${isActive}, "piece_price" = ${singlePiecePrice}, "box_price" = ${fullBoxPrice}, "updatedAt" = NOW()
			WHERE "id" = ${String(req.params.id)} RETURNING *
		`);
		res.json(serializeDatabaseValue(mapMedicineRow(rows[0])));
	} catch (error) {
		next(error);
	}
});

app.delete('/api/admin/medicines/:id', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const medicineId = String(req.params.id);
		const rows = await prisma.$queryRaw(Prisma.sql`
			UPDATE "Medicine" SET "isActive" = false, "updatedAt" = NOW()
			WHERE "id" = ${medicineId} RETURNING *
		`);
		if (rows.length === 0) return res.status(404).json({ error: 'Medicine not found' });
		res.json(serializeDatabaseValue({
			...mapMedicineRow(rows[0]),
			message: 'Medicine deactivated',
		}));
	} catch (error) {
		next(error);
	}
});

app.post('/api/admin/alerts/expiry/send', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const daysRaw = Number.parseInt(req.body?.days, 10);
		const days = Number.isInteger(daysRaw) && daysRaw > 0 ? daysRaw : resolvedExpiryWarningDays;
		const { rows, today } = await listExpiringBatches(days);
		if (!mailTransport) return res.json({ sent: false, reason: 'smtp-not-configured', count: rows.length });
		const lines = rows.map((row) => {
			const expiry = row.expiryDate ? new Date(row.expiryDate).toISOString().slice(0, 10) : 'unknown';
			const status = row.expiryDate && new Date(row.expiryDate) < today ? 'EXPIRED' : 'EXPIRING';
			return `${status} | ${row.brandName} ${row.strength} | batch ${row.batchNumber || '—'} | qty ${row.quantity} | expiry ${expiry}`;
		});
		const text = [
			`Apollo Pharmacy expiry report (${days} day window)`,
			`Generated: ${today.toISOString()}`,
			`Items: ${rows.length}`,
			'',
			...(lines.length ? lines : ['No expiring or expired batches.']),
		].join('\n');
		const result = await sendAdminAlertEmail(`Apollo Pharmacy expiry alert (${rows.length} items)`, text);
		res.json({ ...result, count: rows.length, days });
	} catch (error) {
		next(error);
	}
});

app.get('/api/admin/push/status', requireAdmin, requireStockSchema, async (_req, res) => {
	const vapid = getVapidConfig();
	if (!vapid) return res.json({ enabled: false, reason: 'vapid-not-configured' });
	res.json({ enabled: true, publicKey: vapid.publicKey });
});

app.post('/api/admin/push/subscribe', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		if (!getVapidConfig()) return res.status(503).json({ error: 'Push notifications are not configured (missing VAPID keys)', reason: 'vapid-not-configured' });
		const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : '';
		const p256dh = typeof req.body?.keys?.p256dh === 'string' ? req.body.keys.p256dh : '';
		const auth = typeof req.body?.keys?.auth === 'string' ? req.body.keys.auth : '';
		if (!endpoint || !p256dh || !auth) return res.status(400).json({ error: 'endpoint and keys.p256dh / keys.auth are required' });
		const userAgent = typeof req.get('user-agent') === 'string' ? req.get('user-agent').slice(0, 300) : null;
		const existing = await prisma.$queryRaw(Prisma.sql`SELECT "id" FROM "PushSubscription" WHERE "endpoint" = ${endpoint} LIMIT 1`);
		if (existing.length > 0) {
			await prisma.$executeRaw(Prisma.sql`
				UPDATE "PushSubscription"
				SET "p256dh" = ${p256dh}, "auth" = ${auth}, "userAgent" = ${userAgent}, "createdBy" = ${req.adminId || 'admin'}, "updatedAt" = NOW()
				WHERE "endpoint" = ${endpoint}
			`);
		} else {
			await prisma.$executeRaw(Prisma.sql`
				INSERT INTO "PushSubscription" ("id", "endpoint", "p256dh", "auth", "userAgent", "createdBy", "createdAt", "updatedAt")
				VALUES (${crypto.randomUUID()}, ${endpoint}, ${p256dh}, ${auth}, ${userAgent}, ${req.adminId || 'admin'}, NOW(), NOW())
			`);
		}
		res.status(201).json({ subscribed: true });
	} catch (error) {
		next(error);
	}
});

app.delete('/api/admin/push/subscribe', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : '';
		if (!endpoint) return res.status(400).json({ error: 'endpoint is required' });
		await prisma.$executeRaw(Prisma.sql`DELETE FROM "PushSubscription" WHERE "endpoint" = ${endpoint}`);
		res.json({ subscribed: false });
	} catch (error) {
		next(error);
	}
});

app.post('/api/admin/push/cron/expiry', requireCronOrAdmin, requireStockSchema, async (req, res, next) => {
	try {
		if (!getVapidConfig()) {
			return res.json({ sent: false, reason: 'vapid-not-configured', count: 0 });
		}
		const daysRaw = Number.parseInt(req.body?.days ?? req.query?.days, 10);
		const days = Number.isInteger(daysRaw) && daysRaw > 0 ? daysRaw : resolvedExpiryWarningDays;
		const { rows } = await listExpiringBatches(days);
		const body = rows.length > 0
			? `${rows.length} batch(es) expired or expiring within ${days} days. Open admin to review.`
			: `No expired/expiring batches within ${days} days.`;
		const pushResult = await sendExpiryPushNotifications({
			days,
			title: 'Apollo Pharmacy expiry alert',
			body,
		});
		res.json({ ...pushResult, count: rows.length, days });
	} catch (error) {
		next(error);
	}
});

app.post('/api/appointments', (_req, res) => {
	res.status(410).json({ error: 'Appointments have been removed from this pharmacy.' });
});

app.get('/api/admin/appointments', requireAdmin, (_req, res) => {
	res.status(410).json({ error: 'Appointments have been removed from this pharmacy.' });
});

app.patch('/api/admin/appointments/:id', requireAdmin, (_req, res) => {
	res.status(410).json({ error: 'Appointments have been removed from this pharmacy.' });
});

app.post('/api/admin/medicines/sync', requireAdmin, async (_req, res) => {
	// Catalog sync is disabled: inventory is admin-controlled after the redesign.
	return res.status(410).json({
		error: 'CATALOG_SYNC_DISABLED',
		message: 'Bulk Bangladesh catalog sync is disabled. Create medicines from Admin → Add medicine or confirm a receipt.',
	});
});

app.post('/api/chat', rateLimit('chat', 15, 60_000), async (req, res, next) => {
	const { prompt } = req.body || {};

	if (typeof prompt !== 'string' || prompt.trim().length === 0) {
		return res.status(400).json({ error: 'A non-empty prompt is required' });
	}

	const apiKey = process.env.OPENAI_API_KEY;
	if (!apiKey) {
		return res.status(503).json({ error: 'Chat service is not configured' });
	}

	const systemPrompt = [
		'You are the helpful assistant for a local pharmacy in Bangladesh.',
		'You can help users with medicine catalog questions, wellness tips, and pharmacy services.',
		'You must not diagnose conditions, prescribe medicine, or recommend a dosage.',
		'For medical emergencies, advise the user to contact local emergency services or a qualified doctor.',
		'Keep responses clear and concise. Do not claim to have completed an action unless the application confirms it.',
	].join(' ');

	try {
		const response = await fetch(
			process.env.OPENAI_API_URL || 'https://api.openai.com/v1/chat/completions',
			{
				method: 'POST',
				headers: {
					Authorization: `Bearer ${apiKey}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
					messages: [
						{ role: 'system', content: systemPrompt },
						{ role: 'user', content: prompt.trim() },
					],
					temperature: 0.2,
				}),
			},
		);

		const payload = await response.json();
		if (!response.ok) {
			console.error('AI provider error:', payload);
			return res.status(502).json({ error: 'AI service request failed' });
		}

		const message = payload.choices?.[0]?.message?.content;
		if (typeof message !== 'string') {
			return res.status(502).json({ error: 'AI service returned an invalid response' });
		}

		res.json({ response: message });
	} catch (error) {
		next(error);
	}
});


const getSaleDetails = async (saleId) => {
	const sales = await prisma.$queryRaw(Prisma.sql`SELECT s.*, c."email" AS "customerEmail" FROM "Sale" s LEFT JOIN "Customer" c ON c."id" = s."customerId" WHERE s."id" = ${saleId}`);
	if (!sales.length) return null;
	const items = await prisma.$queryRaw(Prisma.sql`SELECT * FROM "SaleItem" WHERE "saleId" = ${saleId} ORDER BY "id"`);
	return serializeDatabaseValue({ ...sales[0], items });
};

const consumeStockFefo = async (tx, medicineId, amount) => {
	let remaining = amount;
	const allocations = [];
	const batches = await tx.$queryRaw(Prisma.sql`
		SELECT * FROM "StockBatch" WHERE "medicineId" = ${medicineId} AND "quantity" > 0
		AND ("expiryDate" IS NULL OR "expiryDate"::date >= CURRENT_DATE)
		ORDER BY CASE WHEN "expiryDate" IS NULL THEN 1 ELSE 0 END, "expiryDate" ASC, "createdAt" ASC FOR UPDATE
	`);
	for (const batch of batches) {
		if (remaining <= 0) break;
		const take = Math.min(Number(batch.quantity), remaining);
		await tx.$executeRaw(Prisma.sql`UPDATE "StockBatch" SET "quantity" = ${Number(batch.quantity) - take}, "updatedAt" = NOW() WHERE "id" = ${batch.id}`);
		allocations.push({ batch, quantity: take });
		remaining -= take;
	}
	if (remaining > 0) throw Object.assign(new Error('Not enough sellable stock. Expired batches are excluded.'), { statusCode: 400 });
	return allocations;
};

app.post('/api/admin/sales', requireAdmin, requireSalesSchema, async (req, res, next) => {
	const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
	const paymentMethod = typeof req.body?.paymentMethod === 'string' ? req.body.paymentMethod.trim().toUpperCase() : 'CASH';
	const allowedMethods = new Set(['CASH', 'CARD', 'MOBILE_BANKING', 'BANK_TRANSFER']);
	const customerName = typeof req.body?.customerName === 'string' ? req.body.customerName.trim().slice(0, 120) : '';
	const customerPhone = typeof req.body?.customerPhone === 'string' ? req.body.customerPhone.trim().slice(0, 32) : '';
	const customerEmail = typeof req.body?.customerEmail === 'string' ? req.body.customerEmail.trim().slice(0, 160) : '';
	const discount = req.body?.discount == null || req.body.discount === '' ? 0 : Number(req.body.discount);
	const tax = req.body?.tax == null || req.body.tax === '' ? 0 : Number(req.body.tax);
	if (!rawItems.length || rawItems.length > 100) return res.status(400).json({ error: 'Add between 1 and 100 sale items.' });
	if (!allowedMethods.has(paymentMethod)) return res.status(400).json({ error: 'Unsupported payment method.' });
	if (customerPhone && !customerName) return res.status(400).json({ error: 'Customer name is required when a phone number is provided.' });
	if (customerEmail && !/^\S+@\S+\.\S+$/.test(customerEmail)) return res.status(400).json({ error: 'Customer email is invalid.' });
	const quantities = new Map();
	for (const item of rawItems) {
		const medicineId = typeof item?.medicineId === 'string' ? item.medicineId.trim() : '';
		const quantity = Number(item?.quantity);
		if (!medicineId || !Number.isInteger(quantity) || quantity <= 0 || quantity > 100000) return res.status(400).json({ error: 'Each sale item needs a medicine and a positive whole-number quantity.' });
		quantities.set(medicineId, (quantities.get(medicineId) || 0) + quantity);
	}
	if ([...quantities.values()].some((quantity) => quantity > 100000)) return res.status(400).json({ error: 'A medicine quantity is too large.' });
	try {
		const saleId = crypto.randomUUID();
		const invoiceNumber = `AP-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
		await prisma.$transaction(async (tx) => {
			let customerId = null;
			if (customerPhone) {
				const customers = await tx.$queryRaw(Prisma.sql`
					INSERT INTO "Customer" ("id", "name", "phone", "email", "createdAt", "updatedAt")
					VALUES (${crypto.randomUUID()}, ${customerName}, ${customerPhone}, ${customerEmail || null}, NOW(), NOW())
					ON CONFLICT ("phone") DO UPDATE SET "name" = EXCLUDED."name", "email" = COALESCE(EXCLUDED."email", "Customer"."email"), "updatedAt" = NOW()
					RETURNING "id"
				`);
				customerId = customers[0]?.id || null;
			} else if (customerName || customerEmail) {
				const customers = await tx.$queryRaw(Prisma.sql`
					INSERT INTO "Customer" ("id", "name", "phone", "email", "createdAt", "updatedAt")
					VALUES (${crypto.randomUUID()}, ${customerName || 'Customer'}, NULL, ${customerEmail || null}, NOW(), NOW())
					RETURNING "id"
				`);
				customerId = customers[0]?.id || null;
			}
			const prepared = [];
			for (const [medicineId, quantity] of quantities) {
				const rows = await tx.$queryRaw(Prisma.sql`
					SELECT "id", "brandName", "strength", "dosageForm", "availableQty", "piece_price", "isActive"
					FROM "Medicine" WHERE "id" = ${medicineId} FOR UPDATE
				`);
				if (!rows.length) throw Object.assign(new Error('One selected medicine no longer exists.'), { statusCode: 400 });
				const medicine = rows[0];
				if (medicine.isActive === false) throw Object.assign(new Error(`${medicine.brandName} is inactive and cannot be sold.`), { statusCode: 400 });
				const unitPrice = Number(medicine.piece_price ?? 0);
				if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw Object.assign(new Error(`Set a valid selling price for ${medicine.brandName} before selling it.`), { statusCode: 400 });
				await seedLegacyStockBatchIfNeeded(tx, medicineId);
				await recomputeMedicineQty(tx, medicineId);
				prepared.push({ medicine, medicineId, quantity, unitPrice });
			}
			const totals = calculateSaleTotals(prepared, discount, tax);
			await tx.$executeRaw(Prisma.sql`
				INSERT INTO "Sale" ("id", "invoiceNumber", "customerId", "customerName", "customerPhone", "subtotal", "discount", "tax", "total", "paymentMethod", "status", "soldBy", "createdAt")
				VALUES (${saleId}, ${invoiceNumber}, ${customerId}, ${customerName || 'Walk-in customer'}, ${customerPhone || null}, ${totals.subtotal}, ${totals.discount}, ${totals.tax}, ${totals.total}, ${paymentMethod}, 'COMPLETED', ${req.adminId || 'admin'}, NOW())
			`);
			for (const entry of prepared) {
				const beforeRows = await tx.$queryRaw(Prisma.sql`SELECT "availableQty" FROM "Medicine" WHERE "id" = ${entry.medicineId}`);
				let runningStock = Number(beforeRows[0]?.availableQty || 0);
				const allocations = await consumeStockFefo(tx, entry.medicineId, entry.quantity);
				for (const allocation of allocations) {
					const batch = allocation.batch;
					const nextStock = runningStock - allocation.quantity;
					const batchExpiry = batch.expiryDate instanceof Date ? expiryDateToStorageString(batch.expiryDate) : null;
					const lineTotal = Number((allocation.quantity * entry.unitPrice).toFixed(2));
					await tx.$executeRaw(Prisma.sql`
						INSERT INTO "SaleItem" ("id", "saleId", "medicineId", "batchId", "medicineName", "strength", "dosageForm", "batchNumber", "expiryDate", "quantity", "unitPrice", "lineTotal")
						VALUES (${crypto.randomUUID()}, ${saleId}, ${entry.medicineId}, ${batch.id}, ${entry.medicine.brandName}, ${entry.medicine.strength || null}, ${entry.medicine.dosageForm || null}, ${batch.batchNumber || null}, ${batchExpiry}, ${allocation.quantity}, ${entry.unitPrice}, ${lineTotal})
					`);
					await writeStockTransaction(tx, {
						medicineId: entry.medicineId, batchId: batch.id, transactionType: 'SALE',
						quantity: allocation.quantity, previousStock: runningStock, newStock: nextStock,
						batchNumber: batch.batchNumber || null, expiryDate: batch.expiryDate || null,
						reason: `POS sale ${invoiceNumber}`, createdBy: req.adminId || 'admin',
					});
					runningStock = nextStock;
				}
				await recomputeMedicineQty(tx, entry.medicineId);
			}
		}, { maxWait: 10000, timeout: 30000 });
		res.status(201).json(await getSaleDetails(saleId));
	} catch (error) {
		if (error.statusCode === 400) return res.status(400).json({ error: error.message });
		next(error);
	}
});

app.get('/api/admin/customers', requireAdmin, requireSalesSchema, async (req, res, next) => {
	try {
		const { limit, offset, page } = parseLimitOffset(req.query, 25, 100);
		const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
		const pattern = `%${escapeIlikePattern(search)}%`;
		const rows = await prisma.$queryRaw(Prisma.sql`
			SELECT c."id", c."name", c."phone", c."email", c."createdAt",
				COUNT(s."id")::int AS "saleCount", COALESCE(SUM(s."total"), 0)::double precision AS "totalSpent",
				MAX(s."createdAt") AS "lastPurchaseAt"
			FROM "Customer" c LEFT JOIN "Sale" s ON s."customerId" = c."id" AND s."status" = 'COMPLETED'
			WHERE (${search} = '' OR c."name" ILIKE ${pattern} OR COALESCE(c."phone", '') ILIKE ${pattern} OR COALESCE(c."email", '') ILIKE ${pattern})
			GROUP BY c."id" ORDER BY MAX(s."createdAt") DESC NULLS LAST, c."createdAt" DESC
			LIMIT ${limit} OFFSET ${offset}
		`);
		const counts = await prisma.$queryRaw(Prisma.sql`
			SELECT COUNT(*)::int AS "total" FROM "Customer" c
			WHERE (${search} = '' OR c."name" ILIKE ${pattern} OR COALESCE(c."phone", '') ILIKE ${pattern} OR COALESCE(c."email", '') ILIKE ${pattern})
		`);
		const total = Number(counts[0]?.total || 0);
		res.json(serializeDatabaseValue({ items: rows, pagination: { page, limit, offset, total, totalPages: Math.max(1, Math.ceil(total / limit)) } }));
	} catch (error) { next(error); }
});

app.get('/api/admin/sales', requireAdmin, requireSalesSchema, async (req, res, next) => {
	try {
		const { limit, offset, page } = parseLimitOffset(req.query, 25, 100);
		const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
		const pattern = `%${escapeIlikePattern(search)}%`;
		const rows = await prisma.$queryRaw(Prisma.sql`
			SELECT s."id", s."invoiceNumber", s."customerName", s."customerPhone", s."subtotal", s."discount", s."tax", s."total", s."paymentMethod", s."status", s."soldBy", s."createdAt"
			FROM "Sale" s
			WHERE (${search} = '' OR s."invoiceNumber" ILIKE ${pattern} OR s."customerName" ILIKE ${pattern} OR COALESCE(s."customerPhone", '') ILIKE ${pattern})
			ORDER BY s."createdAt" DESC LIMIT ${limit} OFFSET ${offset}
		`);
		const counts = await prisma.$queryRaw(Prisma.sql`SELECT COUNT(*)::int AS "total" FROM "Sale" s WHERE (${search} = '' OR s."invoiceNumber" ILIKE ${pattern} OR s."customerName" ILIKE ${pattern} OR COALESCE(s."customerPhone", '') ILIKE ${pattern})`);
		const total = Number(counts[0]?.total || 0);
		res.json(serializeDatabaseValue({ items: rows, pagination: { page, limit, offset, total, totalPages: Math.max(1, Math.ceil(total / limit)) } }));
	} catch (error) { next(error); }
});

app.get('/api/admin/sales/:id', requireAdmin, requireSalesSchema, async (req, res, next) => {
	try {
		const sale = await getSaleDetails(req.params.id);
		if (!sale) return res.status(404).json({ error: 'Sale not found.' });
		res.json(sale);
	} catch (error) { next(error); }
});


const getPurchaseOrderDetails = async (orderId) => {
	const orders = await prisma.$queryRaw(Prisma.sql`
		SELECT p.*, s."name" AS "supplierName", s."phone" AS "supplierPhone", s."email" AS "supplierEmail"
		FROM "PurchaseOrder" p JOIN "Supplier" s ON s."id" = p."supplierId" WHERE p."id" = ${orderId}
	`);
	if (!orders.length) return null;
	const items = await prisma.$queryRaw(Prisma.sql`
		SELECT i.*, m."availableQty" AS "currentStock"
		FROM "PurchaseOrderItem" i LEFT JOIN "Medicine" m ON m."id" = i."medicineId"
		WHERE i."purchaseOrderId" = ${orderId} ORDER BY i."id"
	`);
	const receipts = await prisma.$queryRaw(Prisma.sql`
		SELECT r.*, COALESCE(json_agg(json_build_object(
			'id', ri."id", 'purchaseOrderItemId', ri."purchaseOrderItemId",
			'batchNumber', ri."batchNumber", 'expiryDate', ri."expiryDate",
			'quantity', ri."quantity", 'unitCost', ri."unitCost"
		)) FILTER (WHERE ri."id" IS NOT NULL), '[]'::json) AS "items"
		FROM "PurchaseOrderReceipt" r LEFT JOIN "PurchaseOrderReceiptItem" ri ON ri."receiptId" = r."id"
		WHERE r."purchaseOrderId" = ${orderId}
		GROUP BY r."id" ORDER BY r."receivedAt" DESC
	`);
	return serializeDatabaseValue({ ...orders[0], items, receipts });
};

app.get('/api/admin/suppliers', requireAdmin, requirePurchasingSchema, async (req, res, next) => {
	try {
		const { limit, offset, page } = parseLimitOffset(req.query, 50, 100);
		const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
		const activeOnly = req.query.includeInactive !== 'true';
		const pattern = `%${escapeIlikePattern(search)}%`;
		const rows = await prisma.$queryRaw(Prisma.sql`
			SELECT s."id", s."name", s."contactName", s."phone", s."email", s."address", s."notes", s."isActive", s."createdAt",
				COUNT(DISTINCT r."id")::int AS "receiptCount", COUNT(DISTINCT p."id")::int AS "purchaseOrderCount"
			FROM "Supplier" s
			LEFT JOIN "StockReceipt" r ON r."supplierId" = s."id"
			LEFT JOIN "PurchaseOrder" p ON p."supplierId" = s."id"
			WHERE (${search} = '' OR s."name" ILIKE ${pattern} OR COALESCE(s."phone", '') ILIKE ${pattern} OR COALESCE(s."email", '') ILIKE ${pattern})
			AND (${activeOnly} = false OR s."isActive" = true)
			GROUP BY s."id" ORDER BY s."name" ASC LIMIT ${limit} OFFSET ${offset}
		`);
		const counts = await prisma.$queryRaw(Prisma.sql`
			SELECT COUNT(*)::int AS "total" FROM "Supplier" s
			WHERE (${search} = '' OR s."name" ILIKE ${pattern} OR COALESCE(s."phone", '') ILIKE ${pattern} OR COALESCE(s."email", '') ILIKE ${pattern})
			AND (${activeOnly} = false OR s."isActive" = true)
		`);
		const total = Number(counts[0]?.total || 0);
		res.json(serializeDatabaseValue({ items: rows, pagination: { page, limit, offset, total, totalPages: Math.max(1, Math.ceil(total / limit)) } }));
	} catch (error) { next(error); }
});

app.post('/api/admin/suppliers', requireAdmin, requirePurchasingSchema, async (req, res, next) => {
	const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 160) : '';
	const contactName = typeof req.body?.contactName === 'string' ? req.body.contactName.trim().slice(0, 120) : null;
	const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim().slice(0, 40) : null;
	const email = typeof req.body?.email === 'string' ? req.body.email.trim().slice(0, 160) : null;
	const address = typeof req.body?.address === 'string' ? req.body.address.trim().slice(0, 500) : null;
	const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 1000) : null;
	if (!name) return res.status(400).json({ error: 'Supplier name is required.' });
	if (email && !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Supplier email is invalid.' });
	try {
		const existing = await prisma.$queryRaw(Prisma.sql`SELECT "id" FROM "Supplier" WHERE LOWER("name") = LOWER(${name}) LIMIT 1`);
		if (existing.length) return res.status(409).json({ error: 'A supplier with this name already exists.' });
		const id = crypto.randomUUID();
		await prisma.$executeRaw(Prisma.sql`
			INSERT INTO "Supplier" ("id", "name", "contactName", "phone", "email", "address", "notes", "isActive", "createdAt", "updatedAt")
			VALUES (${id}, ${name}, ${contactName}, ${phone}, ${email}, ${address}, ${notes}, true, NOW(), NOW())
		`);
		const rows = await prisma.$queryRaw(Prisma.sql`SELECT * FROM "Supplier" WHERE "id" = ${id}`);
		res.status(201).json(serializeDatabaseValue(rows[0]));
	} catch (error) { next(error); }
});

app.patch('/api/admin/suppliers/:id', requireAdmin, requirePurchasingSchema, async (req, res, next) => {
	const fields = ['name', 'contactName', 'phone', 'email', 'address', 'notes'];
	const values = {};
	for (const field of fields) {
		if (Object.prototype.hasOwnProperty.call(req.body || {}, field)) values[field] = typeof req.body[field] === 'string' ? req.body[field].trim() : null;
	}
	if (values.name !== undefined && !values.name) return res.status(400).json({ error: 'Supplier name cannot be empty.' });
	if (values.email && !/^\S+@\S+\.\S+$/.test(values.email)) return res.status(400).json({ error: 'Supplier email is invalid.' });
	const isActive = typeof req.body?.isActive === 'boolean' ? req.body.isActive : undefined;
	try {
		const current = await prisma.$queryRaw(Prisma.sql`SELECT "id" FROM "Supplier" WHERE "id" = ${req.params.id}`);
		if (!current.length) return res.status(404).json({ error: 'Supplier not found.' });
		if (values.name) {
			const duplicate = await prisma.$queryRaw(Prisma.sql`SELECT "id" FROM "Supplier" WHERE LOWER("name") = LOWER(${values.name}) AND "id" <> ${req.params.id} LIMIT 1`);
			if (duplicate.length) return res.status(409).json({ error: 'A supplier with this name already exists.' });
		}
		await prisma.$executeRaw(Prisma.sql`
			UPDATE "Supplier" SET
				"name" = COALESCE(${values.name ?? null}, "name"),
				"contactName" = CASE WHEN ${Object.hasOwn(values, 'contactName')} THEN ${values.contactName} ELSE "contactName" END,
				"phone" = CASE WHEN ${Object.hasOwn(values, 'phone')} THEN ${values.phone} ELSE "phone" END,
				"email" = CASE WHEN ${Object.hasOwn(values, 'email')} THEN ${values.email} ELSE "email" END,
				"address" = CASE WHEN ${Object.hasOwn(values, 'address')} THEN ${values.address} ELSE "address" END,
				"notes" = CASE WHEN ${Object.hasOwn(values, 'notes')} THEN ${values.notes} ELSE "notes" END,
				"isActive" = COALESCE(${isActive ?? null}, "isActive"),
				"updatedAt" = NOW()
			WHERE "id" = ${req.params.id}
		`);
		const rows = await prisma.$queryRaw(Prisma.sql`SELECT * FROM "Supplier" WHERE "id" = ${req.params.id}`);
		res.json(serializeDatabaseValue(rows[0]));
	} catch (error) { next(error); }
});

app.get('/api/admin/purchase-orders', requireAdmin, requirePurchasingSchema, async (req, res, next) => {
	try {
		const { limit, offset, page } = parseLimitOffset(req.query, 25, 100);
		const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim().toUpperCase() : null;
		const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
		const pattern = `%${escapeIlikePattern(search)}%`;
		const rows = await prisma.$queryRaw(Prisma.sql`
			SELECT p."id", p."orderNumber", p."status", p."expectedDate", p."subtotal", p."createdAt", p."orderedAt", p."receivedAt",
				s."id" AS "supplierId", s."name" AS "supplierName",
				COUNT(DISTINCT i."id")::int AS "itemCount", COALESCE(SUM(i."orderedQty"), 0)::int AS "orderedQty", COALESCE(SUM(i."receivedQty"), 0)::int AS "receivedQty"
			FROM "PurchaseOrder" p JOIN "Supplier" s ON s."id" = p."supplierId"
			LEFT JOIN "PurchaseOrderItem" i ON i."purchaseOrderId" = p."id"
			WHERE (${status}::text IS NULL OR p."status" = ${status})
			AND (${search} = '' OR p."orderNumber" ILIKE ${pattern} OR s."name" ILIKE ${pattern})
			GROUP BY p."id", s."id" ORDER BY p."createdAt" DESC LIMIT ${limit} OFFSET ${offset}
		`);
		const counts = await prisma.$queryRaw(Prisma.sql`
			SELECT COUNT(*)::int AS "total" FROM "PurchaseOrder" p JOIN "Supplier" s ON s."id" = p."supplierId"
			WHERE (${status}::text IS NULL OR p."status" = ${status}) AND (${search} = '' OR p."orderNumber" ILIKE ${pattern} OR s."name" ILIKE ${pattern})
		`);
		const total = Number(counts[0]?.total || 0);
		res.json(serializeDatabaseValue({ items: rows, pagination: { page, limit, offset, total, totalPages: Math.max(1, Math.ceil(total / limit)) } }));
	} catch (error) { next(error); }
});

app.get('/api/admin/purchase-orders/:id', requireAdmin, requirePurchasingSchema, async (req, res, next) => {
	try {
		const order = await getPurchaseOrderDetails(req.params.id);
		if (!order) return res.status(404).json({ error: 'Purchase order not found.' });
		res.json(order);
	} catch (error) { next(error); }
});

app.post('/api/admin/purchase-orders', requireAdmin, requirePurchasingSchema, async (req, res, next) => {
	const supplierId = typeof req.body?.supplierId === 'string' ? req.body.supplierId.trim() : '';
	const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
	const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 1000) : null;
	const expectedDate = req.body?.expectedDate ? parseExpiryDate(req.body.expectedDate) : null;
	if (!supplierId) return res.status(400).json({ error: 'Select a supplier.' });
	if (!rawItems.length || rawItems.length > 100) return res.status(400).json({ error: 'Add between 1 and 100 purchase order items.' });
	if (req.body?.expectedDate && !expectedDate) return res.status(400).json({ error: 'Expected delivery date is invalid.' });
	const ids = new Set();
	for (const item of rawItems) {
		const medicineId = typeof item?.medicineId === 'string' ? item.medicineId.trim() : '';
		const qty = Number(item?.orderedQty);
		const cost = Number(item?.unitCost);
		const selling = item?.sellingPrice == null || item.sellingPrice === '' ? null : Number(item.sellingPrice);
		if (!medicineId || ids.has(medicineId)) return res.status(400).json({ error: 'Each medicine can appear only once in a purchase order.' });
		ids.add(medicineId);
		if (!Number.isInteger(qty) || qty <= 0 || qty > 1000000) return res.status(400).json({ error: 'Ordered quantities must be positive whole numbers.' });
		if (!Number.isFinite(cost) || cost < 0) return res.status(400).json({ error: 'Unit costs must be non-negative amounts.' });
		if (selling != null && (!Number.isFinite(selling) || selling < 0)) return res.status(400).json({ error: 'Selling prices must be non-negative amounts.' });
	}
	try {
		const id = crypto.randomUUID();
		const orderNumber = `PO-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
		await prisma.$transaction(async (tx) => {
			const suppliers = await tx.$queryRaw(Prisma.sql`SELECT "id", "isActive" FROM "Supplier" WHERE "id" = ${supplierId} FOR UPDATE`);
			if (!suppliers.length) throw Object.assign(new Error('Supplier not found.'), { statusCode: 400 });
			if (suppliers[0].isActive === false) throw Object.assign(new Error('This supplier is inactive.'), { statusCode: 400 });
			const prepared = [];
			for (const item of rawItems) {
				const medicineId = item.medicineId.trim();
				const rows = await tx.$queryRaw(Prisma.sql`SELECT "id", "brandName", "strength", "dosageForm", "isActive" FROM "Medicine" WHERE "id" = ${medicineId} FOR UPDATE`);
				if (!rows.length || rows[0].isActive === false) throw Object.assign(new Error('A selected medicine is missing or inactive.'), { statusCode: 400 });
				prepared.push({ item, medicine: rows[0], quantity: Number(item.orderedQty), unitCost: Number(item.unitCost), sellingPrice: item.sellingPrice == null || item.sellingPrice === '' ? null : Number(item.sellingPrice) });
			}
			const subtotal = Number(prepared.reduce((sum, x) => sum + x.quantity * x.unitCost, 0).toFixed(2));
			await tx.$executeRaw(Prisma.sql`
				INSERT INTO "PurchaseOrder" ("id", "orderNumber", "supplierId", "status", "expectedDate", "subtotal", "notes", "createdBy", "createdAt", "updatedAt")
				VALUES (${id}, ${orderNumber}, ${supplierId}, 'DRAFT', ${expectedDate}, ${subtotal}, ${notes}, ${req.adminId || 'admin'}, NOW(), NOW())
			`);
			for (const entry of prepared) {
				await tx.$executeRaw(Prisma.sql`
					INSERT INTO "PurchaseOrderItem" ("id", "purchaseOrderId", "medicineId", "medicineName", "strength", "dosageForm", "orderedQty", "receivedQty", "unitCost", "sellingPrice", "lineTotal")
					VALUES (${crypto.randomUUID()}, ${id}, ${entry.medicine.id}, ${entry.medicine.brandName}, ${entry.medicine.strength || null}, ${entry.medicine.dosageForm || null}, ${entry.quantity}, 0, ${entry.unitCost}, ${entry.sellingPrice}, ${Number((entry.quantity * entry.unitCost).toFixed(2))})
				`);
			}
		}, { maxWait: 10000, timeout: 30000 });
		res.status(201).json(await getPurchaseOrderDetails(id));
	} catch (error) {
		if (error.statusCode === 400) return res.status(400).json({ error: error.message });
		next(error);
	}
});

app.patch('/api/admin/purchase-orders/:id/status', requireAdmin, requirePurchasingSchema, async (req, res, next) => {
	const nextStatus = typeof req.body?.status === 'string' ? req.body.status.trim().toUpperCase() : '';
	if (!['ORDERED', 'CANCELLED'].includes(nextStatus)) return res.status(400).json({ error: 'Status must be ORDERED or CANCELLED.' });
	try {
		const result = await prisma.$transaction(async (tx) => {
			const orders = await tx.$queryRaw(Prisma.sql`SELECT "id", "status" FROM "PurchaseOrder" WHERE "id" = ${req.params.id} FOR UPDATE`);
			if (!orders.length) return 'missing';
			if (nextStatus === 'ORDERED' && orders[0].status !== 'DRAFT') throw Object.assign(new Error('Only draft purchase orders can be marked ordered.'), { statusCode: 400 });
			if (nextStatus === 'CANCELLED') {
				const received = await tx.$queryRaw(Prisma.sql`SELECT COALESCE(SUM("receivedQty"), 0)::int AS "received" FROM "PurchaseOrderItem" WHERE "purchaseOrderId" = ${req.params.id}`);
				if (Number(received[0]?.received || 0) > 0) throw Object.assign(new Error('A purchase order with received stock cannot be cancelled.'), { statusCode: 400 });
				if (['RECEIVED', 'CANCELLED'].includes(orders[0].status)) throw Object.assign(new Error('This purchase order cannot be cancelled.'), { statusCode: 400 });
			}
			await tx.$executeRaw(Prisma.sql`UPDATE "PurchaseOrder" SET "status" = ${nextStatus}, "orderedAt" = CASE WHEN ${nextStatus} = 'ORDERED' THEN NOW() ELSE "orderedAt" END, "updatedAt" = NOW() WHERE "id" = ${req.params.id}`);
			return 'updated';
		});
		if (result === 'missing') return res.status(404).json({ error: 'Purchase order not found.' });
		res.json(await getPurchaseOrderDetails(req.params.id));
	} catch (error) {
		if (error.statusCode === 400) return res.status(400).json({ error: error.message });
		next(error);
	}
});

app.post('/api/admin/purchase-orders/:id/receive', requireAdmin, requirePurchasingSchema, async (req, res, next) => {
	const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
	const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 500) : null;
	if (!rawItems.length || rawItems.length > 100) return res.status(400).json({ error: 'Select at least one purchase order line to receive.' });
	const seen = new Set();
	for (const item of rawItems) {
		if (typeof item?.purchaseOrderItemId !== 'string' || !item.purchaseOrderItemId || seen.has(item.purchaseOrderItemId)) return res.status(400).json({ error: 'Each received line must be unique.' });
		seen.add(item.purchaseOrderItemId);
		if (!Number.isInteger(Number(item.quantity)) || Number(item.quantity) <= 0) return res.status(400).json({ error: 'Received quantities must be positive whole numbers.' });
		const expiry = parseExpiryDate(item.expiryDate);
		const today = new Date();
		today.setUTCHours(0, 0, 0, 0);
		if (!expiry || expiry < today) return res.status(400).json({ error: 'Each received batch must have a valid expiry date that is not in the past.' });
	}
	try {
		await prisma.$transaction(async (tx) => {
			const orders = await tx.$queryRaw(Prisma.sql`SELECT "id", "orderNumber", "status" FROM "PurchaseOrder" WHERE "id" = ${req.params.id} FOR UPDATE`);
			if (!orders.length) throw Object.assign(new Error('Purchase order not found.'), { statusCode: 404 });
			if (!['ORDERED', 'PARTIALLY_RECEIVED'].includes(orders[0].status)) throw Object.assign(new Error('Only ordered purchase orders can receive stock.'), { statusCode: 400 });
			const order = orders[0];
			const receiptId = crypto.randomUUID();
			await tx.$executeRaw(Prisma.sql`INSERT INTO "PurchaseOrderReceipt" ("id", "purchaseOrderId", "receivedBy", "notes", "receivedAt") VALUES (${receiptId}, ${order.id}, ${req.adminId || 'admin'}, ${notes}, NOW())`);
			for (const received of rawItems) {
				const lines = await tx.$queryRaw(Prisma.sql`
					SELECT i.*, m."isActive", m."availableQty" FROM "PurchaseOrderItem" i
					JOIN "Medicine" m ON m."id" = i."medicineId"
					WHERE i."id" = ${received.purchaseOrderItemId} AND i."purchaseOrderId" = ${order.id}
					FOR UPDATE OF i, m
				`);
				if (!lines.length) throw Object.assign(new Error('A selected purchase order line does not belong to this order.'), { statusCode: 400 });
				const line = lines[0];
				const quantity = Number(received.quantity);
				const remaining = Number(line.orderedQty) - Number(line.receivedQty);
				if (line.isActive === false) throw Object.assign(new Error(`${line.medicineName} is inactive and cannot receive stock.`), { statusCode: 400 });
				if (quantity > remaining) throw Object.assign(new Error(`Received quantity exceeds the remaining quantity for ${line.medicineName}.`), { statusCode: 400 });
				const expiryDate = parseExpiryDate(received.expiryDate);
				if (!expiryDate) throw Object.assign(new Error(`Expiry date is invalid for ${line.medicineName}.`), { statusCode: 400 });
				const batchNumber = normalizeBatchNumber(received.batchNumber);
				await seedLegacyStockBatchIfNeeded(tx, line.medicineId);
				await recomputeMedicineQty(tx, line.medicineId);
				const beforeRows = await tx.$queryRaw(Prisma.sql`SELECT "availableQty" FROM "Medicine" WHERE "id" = ${line.medicineId}`);
				const previousStock = Number(beforeRows[0]?.availableQty || 0);
				const existingBatch = await findStockBatch(tx, line.medicineId, batchNumber, expiryDate);
				const existingExpiry = existingBatch?.expiryDate ? new Date(existingBatch.expiryDate).toISOString().slice(0, 10) : null;
				const incomingExpiry = expiryDateToStorageString(expiryDate);
				if (existingExpiry && existingExpiry !== incomingExpiry) {
					throw Object.assign(new Error(`Batch ${batchNumber || '(no number)'} already exists for ${line.medicineName} with a different expiry date.`), { statusCode: 400 });
				}
				const batch = await addToStockBatch(tx, {
					medicineId: line.medicineId, batchNumber, expiryDate, quantityDelta: quantity,
					purchasePrice: Number(line.unitCost), sellingPrice: line.sellingPrice == null ? null : Number(line.sellingPrice),
				});
				if (line.sellingPrice != null) {
					await tx.$executeRaw(Prisma.sql`UPDATE "Medicine" SET "piece_price" = ${Number(line.sellingPrice)}, "updatedAt" = NOW() WHERE "id" = ${line.medicineId}`);
				}
				const newStock = await recomputeMedicineQty(tx, line.medicineId);
				if (newStock > 2147483647) throw Object.assign(new Error('Stock quantity is too large.'), { statusCode: 400 });
				await writeStockTransaction(tx, {
					medicineId: line.medicineId, batchId: batch.id, transactionType: 'PURCHASE',
					quantity, previousStock, newStock, batchNumber, expiryDate,
					reason: `Purchase order ${order.orderNumber}`, createdBy: req.adminId || 'admin',
				});
				await tx.$executeRaw(Prisma.sql`
					INSERT INTO "PurchaseOrderReceiptItem" ("id", "receiptId", "purchaseOrderItemId", "batchId", "batchNumber", "expiryDate", "quantity", "unitCost")
					VALUES (${crypto.randomUUID()}, ${receiptId}, ${line.id}, ${batch.id}, ${batchNumber}, ${expiryDateToStorageString(expiryDate)}, ${quantity}, ${Number(line.unitCost)})
				`);
				await tx.$executeRaw(Prisma.sql`UPDATE "PurchaseOrderItem" SET "receivedQty" = "receivedQty" + ${quantity} WHERE "id" = ${line.id}`);
			}
			const remainingRows = await tx.$queryRaw(Prisma.sql`
				SELECT COUNT(*)::int AS "remaining" FROM "PurchaseOrderItem"
				WHERE "purchaseOrderId" = ${order.id} AND "receivedQty" < "orderedQty"
			`);
			const fullyReceived = Number(remainingRows[0]?.remaining || 0) === 0;
			await tx.$executeRaw(Prisma.sql`
				UPDATE "PurchaseOrder" SET "status" = ${fullyReceived ? 'RECEIVED' : 'PARTIALLY_RECEIVED'},
					"receivedAt" = CASE WHEN ${fullyReceived} THEN NOW() ELSE "receivedAt" END, "updatedAt" = NOW()
				WHERE "id" = ${order.id}
			`);
		}, { maxWait: 10000, timeout: 30000 });
		res.json(await getPurchaseOrderDetails(req.params.id));
	} catch (error) {
		if (error.statusCode === 404) return res.status(404).json({ error: error.message });
		if (error.statusCode === 400) return res.status(400).json({ error: error.message });
		next(error);
	}
});


const parseReportDate = (value) => {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
	const date = new Date(`${value}T00:00:00.000Z`);
	return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
};

app.get('/api/admin/reports/sales', requireAdmin, requireSalesSchema, async (req, res, next) => {
	const today = new Date();
	const defaultTo = today.toISOString().slice(0, 10);
	const defaultFromDate = new Date(today);
	defaultFromDate.setUTCDate(defaultFromDate.getUTCDate() - 29);
	const defaultFrom = defaultFromDate.toISOString().slice(0, 10);
	const fromText = typeof req.query.from === 'string' ? req.query.from : defaultFrom;
	const toText = typeof req.query.to === 'string' ? req.query.to : defaultTo;
	const fromDate = parseReportDate(fromText);
	const toDate = parseReportDate(toText);
	if (!fromDate || !toDate || fromDate > toDate) return res.status(400).json({ error: 'Choose a valid report date range.' });
	const endExclusive = new Date(toDate);
	endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
	try {
		const [summaryRows, dailyRows, paymentRows, productRows] = await Promise.all([
			prisma.$queryRaw(Prisma.sql`
				SELECT COUNT(*)::int AS "salesCount",
					COALESCE(SUM("total"), 0)::double precision AS "revenue",
					COALESCE(AVG("total"), 0)::double precision AS "averageSale",
					COALESCE(SUM("discount"), 0)::double precision AS "discounts",
					COALESCE(SUM("tax"), 0)::double precision AS "tax"
				FROM "Sale" WHERE "status" = 'COMPLETED' AND "createdAt" >= ${fromDate} AND "createdAt" < ${endExclusive}
			`),
			prisma.$queryRaw(Prisma.sql`
				SELECT TO_CHAR(DATE_TRUNC('day', "createdAt"), 'YYYY-MM-DD') AS "date",
					COUNT(*)::int AS "salesCount", COALESCE(SUM("total"), 0)::double precision AS "revenue"
				FROM "Sale" WHERE "status" = 'COMPLETED' AND "createdAt" >= ${fromDate} AND "createdAt" < ${endExclusive}
				GROUP BY DATE_TRUNC('day', "createdAt") ORDER BY DATE_TRUNC('day', "createdAt") ASC
			`),
			prisma.$queryRaw(Prisma.sql`
				SELECT "paymentMethod", COUNT(*)::int AS "salesCount",
					COALESCE(SUM("total"), 0)::double precision AS "revenue"
				FROM "Sale" WHERE "status" = 'COMPLETED' AND "createdAt" >= ${fromDate} AND "createdAt" < ${endExclusive}
				GROUP BY "paymentMethod" ORDER BY "revenue" DESC
			`),
			prisma.$queryRaw(Prisma.sql`
				SELECT i."medicineId", i."medicineName", SUM(i."quantity")::int AS "quantitySold",
					COALESCE(SUM(i."lineTotal"), 0)::double precision AS "revenue"
				FROM "SaleItem" i JOIN "Sale" s ON s."id" = i."saleId"
				WHERE s."status" = 'COMPLETED' AND s."createdAt" >= ${fromDate} AND s."createdAt" < ${endExclusive}
				GROUP BY i."medicineId", i."medicineName" ORDER BY "quantitySold" DESC, "revenue" DESC LIMIT 10
			`)
		]);
		res.json(serializeDatabaseValue({
			range: { from: fromText, to: toText },
			summary: summaryRows[0] || { salesCount: 0, revenue: 0, averageSale: 0, discounts: 0, tax: 0 },
			daily: dailyRows, payments: paymentRows, topMedicines: productRows,
		}));
	} catch (error) { next(error); }
});

const escapeCsvCell = (value) => {
	const text = value == null ? '' : String(value);
	if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
	return text;
};

const sendCsv = (res, filename, headers, rows) => {
	const lines = [headers.join(',')];
	for (const row of rows) {
		lines.push(headers.map((header) => escapeCsvCell(row[header])).join(','));
	}
	res.setHeader('Content-Type', 'text/csv; charset=utf-8');
	res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
	res.send(lines.join('\n'));
};

app.get('/api/admin/export/stock.csv', requireAdmin, requireStockSchema, async (_req, res, next) => {
	try {
		const rows = await prisma.$queryRaw(Prisma.sql`
			SELECT "brandName", "genericName", "manufacturer", "strength", "availableQty",
				"piece_price" AS "singlePiecePrice", "box_price" AS "fullBoxPrice"
			FROM "Medicine"
			ORDER BY "brandName" ASC, "strength" ASC
		`);
		sendCsv(res, 'apollo-stock.csv', [
			'brandName', 'genericName', 'manufacturer', 'strength', 'availableQty', 'singlePiecePrice', 'fullBoxPrice',
		], rows.map((row) => ({
			...row,
			singlePiecePrice: Number(row.singlePiecePrice ?? 0),
			fullBoxPrice: Number(row.fullBoxPrice ?? 0),
		})));
	} catch (error) {
		next(error);
	}
});

app.get('/api/admin/export/transactions.csv', requireAdmin, requireStockSchema, async (req, res, next) => {
	try {
		const from = parseExpiryDate(req.query.from) || (typeof req.query.from === 'string' && req.query.from ? new Date(req.query.from) : null);
		const to = parseExpiryDate(req.query.to) || (typeof req.query.to === 'string' && req.query.to ? new Date(req.query.to) : null);
		const fromDate = from && !Number.isNaN(from.getTime()) ? from : null;
		let toDate = to && !Number.isNaN(to.getTime()) ? to : null;
		if (toDate && typeof req.query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to.trim())) {
			toDate = new Date(toDate);
			toDate.setUTCHours(23, 59, 59, 999);
		}
		const conditions = [];
		if (fromDate) conditions.push(Prisma.sql`t."createdAt" >= ${fromDate}`);
		if (toDate) conditions.push(Prisma.sql`t."createdAt" <= ${toDate}`);
		const whereSql = conditions.length > 0
			? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
			: Prisma.empty;
		const rows = await prisma.$queryRaw(Prisma.sql`
			SELECT t."createdAt", m."brandName", m."strength", t."transactionType", t."quantity",
				t."previousStock", t."newStock", t."batchNumber", t."expiryDate", t."reason", t."createdBy"
			FROM "StockTransaction" t
			LEFT JOIN "Medicine" m ON m."id" = t."medicineId"
			${whereSql}
			ORDER BY t."createdAt" DESC
			LIMIT 5000
		`);
		sendCsv(res, 'apollo-transactions.csv', [
			'createdAt', 'brandName', 'strength', 'transactionType', 'quantity',
			'previousStock', 'newStock', 'batchNumber', 'expiryDate', 'reason', 'createdBy',
		], rows.map((row) => ({
			...row,
			createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : '',
		})));
	} catch (error) {
		next(error);
	}
});

app.use((error, _req, res, _next) => {
	console.error(error);
	const message = typeof error?.message === 'string' && error.message.trim()
		? error.message.trim()
		: 'Internal server error';
	const expose = process.env.NODE_ENV !== 'production' || Boolean(error?.expose);
	res.status(Number.isInteger(error?.statusCode) ? error.statusCode : 500).json({
		error: expose ? message : 'Internal server error',
	});
});

if (require.main === module) {
	const port = process.env.PORT || 5000;
	app.listen(port, () => console.log(`Apollo Pharmacy API listening on port ${port}`));
}

module.exports = app;
