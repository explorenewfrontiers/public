import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import XLSX from 'xlsx';
import type Stripe from 'stripe';
import { parseProductCatalog, syncProductsToStripe } from './catalog.js';

function writeTypedSheet(
  filePath: string,
  headers: string[],
  rows: Array<Array<{ t: 's' | 'n' | 'b'; v: string | number | boolean }>>
): void {
  const worksheet = XLSX.utils.aoa_to_sheet([headers]);
  rows.forEach((cells, rowIndex) => {
    cells.forEach((cell, columnIndex) => {
      const addr = XLSX.utils.encode_cell({ r: rowIndex + 1, c: columnIndex });
      worksheet[addr] = { t: cell.t, v: cell.v };
    });
  });
  worksheet['!ref'] = XLSX.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: rows.length, c: headers.length - 1 },
  });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Products');
  XLSX.writeFile(workbook, filePath);
}

function writeTypedRow(
  filePath: string,
  headers: string[],
  cells: Array<{ t: 's' | 'n' | 'b'; v: string | number | boolean }>
): void {
  writeTypedSheet(filePath, headers, [cells]);
}

function createMockStripe() {
  const createdProducts: Array<Record<string, unknown>> = [];
  const createdPrices: Array<Record<string, unknown>> = [];
  const updatedProducts: Array<Record<string, unknown>> = [];
  const retrieveById: Record<string, Record<string, unknown>> = {};
  const retrieveCalls: Array<string | number | boolean> = [];
  let productSeq = 0;

  const stripe = {
    products: {
      retrieve: async (id: string) => {
        retrieveCalls.push(id);
        if (!retrieveById[id as string]) {
          throw new Error(`No such product: ${id}`);
        }
        return retrieveById[id as string];
      },
      update: async (id: string, data: Record<string, unknown>) => {
        const updated = { id, ...data };
        updatedProducts.push(updated);
        retrieveById[id] = { ...retrieveById[id], ...updated };
        return updated;
      },
      create: async (data: Record<string, unknown>) => {
        const product = { id: `prod_${++productSeq}`, ...data };
        createdProducts.push(product);
        retrieveById[product.id as string] = product;
        return product;
      },
    },
    prices: {
      create: async (data: Record<string, unknown>) => {
        const price = { id: `price_${createdPrices.length + 1}`, ...data };
        createdPrices.push(price);
        return price;
      },
      list: async () => ({ data: [] }),
    },
  };

  return {
    stripe: stripe as unknown as Stripe,
    createdProducts,
    createdPrices,
    updatedProducts,
    retrieveById,
    retrieveCalls,
  };
}

describe('parseProductCatalog remaining inventory/tier/barcode isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-inv-tier-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores Inventory Quantity / Stock / Quantity / Variant Inventory Qty and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'inventory.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Inventory Quantity', 'Stock', 'Quantity', 'Variant Inventory Qty'],
      [
        { t: 's', v: 'Limited Mug' },
        { t: 'n', v: 10 },
        { t: 'n', v: 3 },
        { t: 'n', v: 3 },
        { t: 'n', v: 3 },
        { t: 'n', v: 3 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Limited Mug');
    assert.equal(products[0]?.price, 10);
    assert.equal('inventory' in (products[0] ?? {}), false);
    assert.equal('inventory_quantity' in (products[0] ?? {}), false);
    assert.equal('stock' in (products[0] ?? {}), false);
    assert.equal('quantity' in (products[0] ?? {}), false);
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 3);
  });

  it('ignores Min Qty / Bulk Price / tier_price / From Quantity and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'tiers.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Min Qty', 'Bulk Price', 'tier_price', 'From Quantity'],
      [
        { t: 's', v: 'Wholesale Mug' },
        { t: 'n', v: 10 },
        { t: 'n', v: 12 },
        { t: 'n', v: 8 },
        { t: 'n', v: 8 },
        { t: 'n', v: 12 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Wholesale Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.price, 8);
    assert.notEqual(products[0]?.price, 96);
    assert.equal('tiers' in (products[0] ?? {}), false);
    assert.equal('billing_scheme' in (products[0] ?? {}), false);
    assert.equal('min_qty' in (products[0] ?? {}), false);
    assert.equal('bulk_price' in (products[0] ?? {}), false);
  });

  it('ignores Barcode / GTIN / UPC / EAN13 / Variant Barcode while still mapping SKU', async () => {
    const filePath = path.join(tmpDir, 'barcode.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'SKU', 'Barcode', 'GTIN', 'UPC', 'EAN13', 'Variant Barcode'],
      [
        { t: 's', v: 'Scannable Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'MUG-SKU' },
        { t: 's', v: '0123456789012' },
        { t: 's', v: '0123456789012' },
        { t: 's', v: '012345678905' },
        { t: 's', v: '0123456789012' },
        { t: 's', v: '0123456789012' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Scannable Mug');
    assert.equal(products[0]?.sku, 'MUG-SKU');
    assert.equal(products[0]?.metadata?.sku, 'MUG-SKU');
    assert.notEqual(products[0]?.sku, '0123456789012');
    assert.notEqual(products[0]?.id, '0123456789012');
    assert.equal('barcode' in (products[0] ?? {}), false);
    assert.equal('gtin' in (products[0] ?? {}), false);
    assert.equal('upc' in (products[0] ?? {}), false);
    assert.equal('ean13' in (products[0] ?? {}), false);
    assert.equal('barcode' in (products[0]?.metadata ?? {}), false);
    assert.equal('gtin' in (products[0]?.metadata ?? {}), false);
  });
});

describe('syncProductsToStripe remaining inventory/tier/barcode isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('omits inventory on create so a stock of 3 still mints an unlimited Stripe product', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-inv-sync-'));
    try {
      const filePath = path.join(dir, 'inventory.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Inventory Quantity', 'Stock', 'Variant Inventory Qty'],
        [
          { t: 's', v: 'Limited Mug' },
          { t: 'n', v: 10 },
          { t: 'n', v: 3 },
          { t: 'n', v: 3 },
          { t: 'n', v: 3 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Limited Mug');
      assert.equal('inventory' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('inventory_quantity' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdProducts[0] as { inventory_quantity?: number })?.inventory_quantity,
        3
      );
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('inventory' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('inventory_quantity' in (mockStripe.createdPrices[0] ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mints a 1000-cent one-time price with no tiers for list $10 / bulk $8 at qty 12', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-tier-sync-'));
    try {
      const filePath = path.join(dir, 'tiers.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Min Qty', 'Bulk Price', 'tier_price'],
        [
          { t: 's', v: 'Wholesale Mug' },
          { t: 'n', v: 10 },
          { t: 'n', v: 12 },
          { t: 'n', v: 8 },
          { t: 'n', v: 8 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 800);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 9600);
      assert.equal('billing_scheme' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdPrices[0] as { billing_scheme?: string })?.billing_scheme,
        'tiered'
      );
      assert.equal('tiers' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('tiers_mode' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('transform_quantity' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Wholesale Mug');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('puts SKU in price metadata but omits barcode/GTIN/UPC/EAN from product and price', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-barcode-sync-'));
    try {
      const filePath = path.join(dir, 'barcode.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'SKU', 'Barcode', 'GTIN', 'UPC', 'EAN13'],
        [
          { t: 's', v: 'Scannable Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'MUG-SKU' },
          { t: 's', v: '0123456789012' },
          { t: 's', v: '0123456789012' },
          { t: 's', v: '012345678905' },
          { t: 's', v: '0123456789012' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      const metadata = mockStripe.createdProducts[0]?.metadata as Record<string, string> | undefined;
      assert.equal(metadata?.sku, 'MUG-SKU');
      assert.equal('barcode' in (metadata ?? {}), false);
      assert.equal('gtin' in (metadata ?? {}), false);
      assert.equal('upc' in (metadata ?? {}), false);
      assert.equal('ean13' in (metadata ?? {}), false);
      assert.notEqual(metadata?.sku, '0123456789012');
      assert.equal('barcode' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdPrices.length, 1);
      const priceMetadata = mockStripe.createdPrices[0]?.metadata as Record<string, string> | undefined;
      assert.equal(priceMetadata?.sku, 'MUG-SKU');
      assert.equal('barcode' in (priceMetadata ?? {}), false);
      assert.equal('lookup_key' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdPrices[0] as { lookup_key?: string })?.lookup_key,
        '0123456789012'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits inventory, tiers, and barcode on the existing product', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-inv-update-'));
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'Inventory Quantity',
          'Min Qty',
          'Bulk Price',
          'Barcode',
          'SKU',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Limited Mug' },
          { t: 'n', v: 8 },
          { t: 'n', v: 3 },
          { t: 'n', v: 12 },
          { t: 'n', v: 6 },
          { t: 's', v: '0123456789012' },
          { t: 's', v: 'MUG-SKU' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      mockStripe.retrieveById.prod_live = {
        id: 'prod_live',
        name: 'Live Mug',
      };

      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(result.updated.length, 1);
      assert.equal(result.created.length, 0);
      assert.equal(mockStripe.updatedProducts[0]?.name, 'Limited Mug');
      assert.equal('inventory_quantity' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('billing_scheme' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('barcode' in (mockStripe.updatedProducts[0] ?? {}), false);
      const metadata = mockStripe.updatedProducts[0]?.metadata as Record<string, string> | undefined;
      assert.equal(metadata?.sku, 'MUG-SKU');
      assert.equal('barcode' in (metadata ?? {}), false);
      assert.equal(mockStripe.createdPrices.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
