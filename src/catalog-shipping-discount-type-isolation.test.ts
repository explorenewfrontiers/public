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

describe('parseProductCatalog remaining shipping/discount/type isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-ship-disc-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores Requires Shipping / shippable / Weight / Variant Grams and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'shipping.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'Requires Shipping',
        'shippable',
        'Weight',
        'Variant Grams',
        'Shipping Weight',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 'b', v: true },
        { t: 'b', v: true },
        { t: 'n', v: 1.25 },
        { t: 'n', v: 500 },
        { t: 'n', v: 1.25 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.equal('shippable' in (products[0] ?? {}), false);
    assert.equal('requires_shipping' in (products[0] ?? {}), false);
    assert.equal('weight' in (products[0] ?? {}), false);
    assert.equal('package_dimensions' in (products[0] ?? {}), false);
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 500);
    assert.notEqual(products[0]?.price, 1.25);
  });

  it('ignores Discount / Discount Percent / Discount % / Promo and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'discount.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Discount', 'Discount Percent', 'Discount %', 'Promo'],
      [
        { t: 's', v: 'Sale Mug' },
        { t: 'n', v: 10 },
        { t: 'n', v: 2 },
        { t: 'n', v: 20 },
        { t: 'n', v: 0.2 },
        { t: 's', v: 'SAVE20' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Sale Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.price, 8);
    assert.notEqual(products[0]?.price, 2);
    assert.notEqual(products[0]?.price, 20);
    assert.notEqual(products[0]?.price, 0.2);
    assert.equal('discount' in (products[0] ?? {}), false);
    assert.equal('discount_percent' in (products[0] ?? {}), false);
    assert.equal('promo' in (products[0] ?? {}), false);
    assert.equal('coupon' in (products[0] ?? {}), false);
  });

  it('ignores Type / Product Type / Gift Card and does not set Stripe product type', async () => {
    const filePath = path.join(tmpDir, 'type.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Type', 'Product Type', 'Gift Card'],
      [
        { t: 's', v: 'Support Retainer' },
        { t: 'n', v: 10 },
        { t: 's', v: 'service' },
        { t: 's', v: 'Digital' },
        { t: 'b', v: true },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Support Retainer');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'service');
    assert.notEqual(products[0]?.name, 'Digital');
    assert.equal('type' in (products[0] ?? {}), false);
    assert.equal('product_type' in (products[0] ?? {}), false);
    assert.equal('gift_card' in (products[0] ?? {}), false);
    assert.equal('type' in (products[0]?.metadata ?? {}), false);
    assert.equal('product_type' in (products[0]?.metadata ?? {}), false);
  });
});

describe('syncProductsToStripe remaining shipping/discount/type isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('omits shippable and package_dimensions so a physical SKU still mints as a digital-default product', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-ship-sync-'));
    try {
      const filePath = path.join(dir, 'shipping.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Requires Shipping', 'Weight', 'Variant Grams'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 'b', v: true },
          { t: 'n', v: 1.25 },
          { t: 'n', v: 500 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal('shippable' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdProducts[0] as { shippable?: boolean })?.shippable,
        true
      );
      assert.equal('package_dimensions' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('shipping' in (mockStripe.createdPrices[0] ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mints a 1000-cent list price with no coupon for $10 minus 20% / $2 off', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-disc-sync-'));
    try {
      const filePath = path.join(dir, 'discount.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Discount', 'Discount Percent', 'Promo'],
        [
          { t: 's', v: 'Sale Mug' },
          { t: 'n', v: 10 },
          { t: 'n', v: 2 },
          { t: 'n', v: 20 },
          { t: 's', v: 'SAVE20' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 800);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 200);
      assert.equal('coupon' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('discounts' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('percent_off' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Sale Mug');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits type so a service / gift-card row still mints as a default Stripe good', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-type-sync-'));
    try {
      const filePath = path.join(dir, 'type.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Type', 'Product Type', 'Gift Card'],
        [
          { t: 's', v: 'Support Retainer' },
          { t: 'n', v: 10 },
          { t: 's', v: 'service' },
          { t: 's', v: 'Digital' },
          { t: 'b', v: true },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Support Retainer');
      assert.equal('type' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdProducts[0] as { type?: string })?.type,
        'service'
      );
      assert.equal('gift_card' in (mockStripe.createdProducts[0] ?? {}), false);
      const metadata = mockStripe.createdProducts[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('type' in (metadata ?? {}), false);
      assert.equal('product_type' in (metadata ?? {}), false);
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits shipping, discount, and type on the existing product', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-ship-update-'));
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'Requires Shipping',
          'Weight',
          'Discount Percent',
          'Type',
          'Gift Card',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 8 },
          { t: 'b', v: true },
          { t: 'n', v: 1.25 },
          { t: 'n', v: 20 },
          { t: 's', v: 'service' },
          { t: 'b', v: true },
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
      assert.equal(mockStripe.updatedProducts[0]?.name, 'Ceramic Mug');
      assert.equal('shippable' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('package_dimensions' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('type' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.updatedProducts[0] as { type?: string })?.type,
        'service'
      );
      assert.equal(mockStripe.createdPrices.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
