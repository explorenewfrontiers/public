import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import XLSX from 'xlsx';
import type Stripe from 'stripe';
import {
  parseProductCatalog,
  syncProductsToStripe,
  type ProductRow,
} from './catalog.js';

function writeCatalog(rows: Record<string, unknown>[], filePath: string): void {
  const worksheet = XLSX.utils.json_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Products');
  XLSX.writeFile(workbook, filePath);
}

function writeAoa(filePath: string, rows: unknown[][]): void {
  const worksheet = XLSX.utils.aoa_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Products');
  XLSX.writeFile(workbook, filePath);
}

/** Force a string cell so Excel-style text `"0"` is not coerced to numeric 0. */
function writeTypedRow(
  filePath: string,
  headers: string[],
  cells: Array<{ t: 's' | 'n'; v: string | number }>
): void {
  const worksheet = XLSX.utils.aoa_to_sheet([headers]);
  cells.forEach((cell, index) => {
    const addr = XLSX.utils.encode_cell({ r: 1, c: index });
    worksheet[addr] = { t: cell.t, v: cell.v };
  });
  worksheet['!ref'] = XLSX.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: 1, c: headers.length - 1 },
  });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Products');
  XLSX.writeFile(workbook, filePath);
}

function createMockStripe() {
  const createdProducts: Array<Record<string, unknown>> = [];
  const createdPrices: Array<Record<string, unknown>> = [];
  const retrieveById: Record<string, Record<string, unknown>> = {};
  const retrieveCalls: Array<string | number | boolean> = [];
  const createCalls: Array<Record<string, unknown>> = [];
  let productSeq = 0;
  let priceCreateError: Error | undefined;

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
        retrieveById[id] = { ...retrieveById[id], ...updated };
        return updated;
      },
      create: async (data: Record<string, unknown>) => {
        createCalls.push(data);
        const product = { id: `prod_${++productSeq}`, ...data };
        createdProducts.push(product);
        retrieveById[product.id as string] = product;
        return product;
      },
    },
    prices: {
      create: async (data: Record<string, unknown>) => {
        if (priceCreateError) {
          const error = priceCreateError;
          priceCreateError = undefined;
          throw error;
        }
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
    retrieveById,
    retrieveCalls,
    createCalls,
    failNextPriceCreate(error: Error) {
      priceCreateError = error;
    },
  };
}

describe('parseProductCatalog remaining falsy-SKU, boolean-false, and file isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-falsy-sku-file-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('throws when the catalog file is missing instead of returning an empty catalog', async () => {
    const missingPath = path.join(tmpDir, 'does-not-exist.xlsx');

    await assert.rejects(
      () => parseProductCatalog(missingPath),
      (error: unknown) => {
        assert.equal(error instanceof Error, true);
        assert.match(String(error), /ENOENT|no such file|Cannot find|not found/i);
        return true;
      }
    );
  });

  it('treats a boolean Price of false (Excel FALSE) as $0, not NaN', async () => {
    const filePath = path.join(tmpDir, 'boolean-false-price.xlsx');
    writeAoa(filePath, [
      ['Name', 'Price'],
      ['Flagged', false],
    ]);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Flagged');
    assert.equal(products[0]?.price, 0);
    assert.equal(Number.isNaN(products[0]?.price), false);
  });

  it('drops a numeric SKU of 0 to empty metadata instead of keeping 0', async () => {
    const filePath = path.join(tmpDir, 'numeric-zero-sku.xlsx');
    writeAoa(filePath, [
      ['Name', 'Price', 'SKU'],
      ['Mug', 12, 0],
    ]);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.sku, '');
    assert.equal(products[0]?.metadata?.sku, '');
    assert.notEqual(products[0]?.sku, 0);
  });

  it('keeps a text SKU of "0" instead of dropping it like numeric 0', async () => {
    const filePath = path.join(tmpDir, 'text-zero-sku.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'SKU'],
      [
        { t: 's', v: 'Mug' },
        { t: 'n', v: 12 },
        { t: 's', v: '0' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.sku, '0');
    assert.equal(products[0]?.metadata?.sku, '0');
  });

  it('parses a currency-code-suffixed Price (29.99USD) as 29.99 instead of NaN', async () => {
    const filePath = path.join(tmpDir, 'usd-suffix-price.xlsx');
    writeCatalog([{ Name: 'Tagged', Price: '29.99USD' }], filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 29.99);
    assert.equal(Number.isNaN(products[0]?.price), false);
  });

  it('truncates an underscore-thousands Price at the underscore (1000x undercharge)', async () => {
    const filePath = path.join(tmpDir, 'underscore-thousands.xlsx');
    writeCatalog([{ Name: 'Bulk', Price: '1_234.50' }], filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 1);
  });

  it('keeps a date-serial ID as the retrieve key instead of dropping it like numeric 0', async () => {
    const filePath = path.join(tmpDir, 'date-serial-id.xlsx');
    const worksheet = XLSX.utils.aoa_to_sheet([
      ['ID', 'Name', 'Price'],
      [null, 'Dated', 8],
    ]);
    worksheet.A2 = { t: 'n', v: 45488, z: 'm/d/yy' };
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Products');
    XLSX.writeFile(workbook, filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.id, 45488);
    assert.notEqual(products[0]?.id, '');
    assert.equal(products[0]?.name, 'Dated');
  });
});

describe('syncProductsToStripe remaining falsy-SKU, boolean-false, and fallback-price abort', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('syncs a boolean Price of false as unit_amount 0 (free), not NaN', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-bool-false-price-sync-'));
    try {
      const filePath = path.join(dir, 'bool-false-price.xlsx');
      writeAoa(filePath, [
        ['Name', 'Price'],
        ['Flagged', false],
      ]);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 0);
      assert.equal(Number.isNaN(mockStripe.createdPrices[0]?.unit_amount), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits a numeric SKU of 0 from Stripe metadata (empty string, not 0)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-zero-sku-sync-'));
    try {
      const filePath = path.join(dir, 'zero-sku.xlsx');
      writeAoa(filePath, [
        ['Name', 'Price', 'SKU'],
        ['Mug', 12, 0],
      ]);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.createdProducts[0]?.metadata, {
        category: '',
        sku: '',
      });
      const priceMetadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, unknown>
        | undefined;
      assert.equal(priceMetadata?.sku, '');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends a text SKU of "0" to Stripe metadata instead of dropping it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-text-zero-sku-sync-'));
    try {
      const filePath = path.join(dir, 'text-zero-sku.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'SKU'],
        [
          { t: 's', v: 'Mug' },
          { t: 'n', v: 12 },
          { t: 's', v: '0' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(
        (mockStripe.createdProducts[0]?.metadata as Record<string, unknown> | undefined)?.sku,
        '0'
      );
      const priceMetadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, unknown>
        | undefined;
      assert.equal(priceMetadata?.sku, '0');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a 29.99USD Price as unit_amount 2999, not NaN', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-usd-suffix-sync-'));
    try {
      const filePath = path.join(dir, 'usd-suffix.xlsx');
      writeCatalog([{ Name: 'Tagged', Price: '29.99USD' }], filePath);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 2999);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs an underscore-thousands Price as unit_amount 100 (1000x undercharge vs $1234.50)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-underscore-sync-'));
    try {
      const filePath = path.join(dir, 'underscore.xlsx');
      writeCatalog([{ Name: 'Bulk', Price: '1_234.50' }], filePath);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 100);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses a date-serial Excel ID as the Stripe retrieve key', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-date-id-sync-'));
    try {
      const filePath = path.join(dir, 'date-id.xlsx');
      const worksheet = XLSX.utils.aoa_to_sheet([
        ['ID', 'Name', 'Price'],
        [null, 'Dated', 8],
      ]);
      worksheet.A2 = { t: 'n', v: 45488, z: 'm/d/yy' };
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Products');
      XLSX.writeFile(workbook, filePath);

      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.retrieveCalls, [45488]);
      assert.equal(result.updated.length, 0);
      assert.equal(result.created.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 800);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts later rows when retrieve-miss fallback prices.create throws, leaving an orphan product', async () => {
    const mockStripe = createMockStripe();
    mockStripe.failNextPriceCreate(new Error('price create rejected'));

    const products: ProductRow[] = [
      { id: 'prod_missing', name: 'First', price: 10, currency: 'usd' },
      { name: 'Second', price: 20, currency: 'usd' },
    ];

    await assert.rejects(
      () => syncProductsToStripe(products, mockStripe.stripe),
      /price create rejected/
    );

    // Retrieve-miss rethrows into the outer catch, which creates the product then
    // throws on prices.create with no inner try — unlike the no-id path, which
    // duplicates instead of aborting.
    assert.deepEqual(mockStripe.retrieveCalls, ['prod_missing']);
    assert.equal(mockStripe.createdProducts.length, 1);
    assert.equal(mockStripe.createdProducts[0]?.name, 'First');
    assert.equal(mockStripe.createdPrices.length, 0);
    assert.equal(mockStripe.createCalls.length, 1);
  });
});
