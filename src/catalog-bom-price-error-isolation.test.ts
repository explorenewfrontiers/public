import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import XLSX from 'xlsx';
import type Stripe from 'stripe';
import { parseProductCatalog, syncProductsToStripe } from './catalog.js';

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

/** Force a typed cell so Excel-style errors, blanks, and signed prices are not coerced. */
function writeTypedRow(
  filePath: string,
  headers: string[],
  cells: Array<{ t: 's' | 'n' | 'e'; v: string | number; w?: string }>
): void {
  const worksheet = XLSX.utils.aoa_to_sheet([headers]);
  cells.forEach((cell, index) => {
    const addr = XLSX.utils.encode_cell({ r: 1, c: index });
    worksheet[addr] = { t: cell.t, v: cell.v, w: cell.w };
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
  const updatedProducts: Array<Record<string, unknown>> = [];
  const retrieveById: Record<string, Record<string, unknown>> = {};
  const retrieveCalls: Array<string | number | boolean> = [];
  const createCalls: Array<Record<string, unknown>> = [];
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
        retrieveById[id] = { ...retrieveById[id], ...updated };
        updatedProducts.push(updated);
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
    createCalls,
  };
}

describe('parseProductCatalog remaining BOM-Price, plus-space, and error-typed isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-bom-price-error-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('treats a BOM-prefixed Price header as missing, so the amount becomes $0', async () => {
    const filePath = path.join(tmpDir, 'bom-price-header.xlsx');
    writeAoa(filePath, [
      ['\uFEFFPrice', 'Name'],
      [12, 'Mug'],
    ]);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 12);
    assert.equal(products[0]?.name, 'Mug');
  });

  it('yields NaN for a plus-space Price (+ 29.99) instead of parsing 2999 cents', async () => {
    const filePath = path.join(tmpDir, 'plus-space-price.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: 'Mug' },
        { t: 's', v: '+ 29.99' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(Number.isNaN(products[0]?.price), true);
    assert.notEqual(products[0]?.price, 29.99);
  });

  it('forwards Currency $ as $ instead of falling through to usd', async () => {
    const filePath = path.join(tmpDir, 'currency-dollar.xlsx');
    writeCatalog([{ Name: 'Mug', Price: 12, Currency: '$' }], filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.currency, '$');
    assert.notEqual(products[0]?.currency, 'usd');
  });

  it('treats an Excel error-typed ID as missing, so the Stripe id is dropped', async () => {
    const filePath = path.join(tmpDir, 'error-typed-id.xlsx');
    writeTypedRow(
      filePath,
      ['ID', 'Name', 'Price'],
      [
        { t: 'e', v: 42, w: '#N/A' },
        { t: 's', v: 'Mug' },
        { t: 'n', v: 12 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.id, '');
    assert.notEqual(products[0]?.id, '#N/A');
    assert.equal(products[0]?.name, 'Mug');
    assert.equal(products[0]?.price, 12);
  });

  it('treats an Excel error-typed Name as missing, so the row becomes Unnamed Product', async () => {
    const filePath = path.join(tmpDir, 'error-typed-name.xlsx');
    writeTypedRow(
      filePath,
      ['ID', 'Name', 'Price'],
      [
        { t: 's', v: 'prod_live' },
        { t: 'e', v: 42, w: '#N/A' },
        { t: 'n', v: 12 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Unnamed Product');
    assert.notEqual(products[0]?.name, '#N/A');
    assert.equal(products[0]?.id, 'prod_live');
    assert.equal(products[0]?.price, 12);
  });

  it('falls through an Excel error-typed Currency to usd instead of throwing', async () => {
    const filePath = path.join(tmpDir, 'error-typed-currency.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Currency'],
      [
        { t: 's', v: 'Mug' },
        { t: 'n', v: 12 },
        { t: 'e', v: 42, w: '#N/A' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.price, 12);
    assert.equal(products[0]?.name, 'Mug');
  });
});

describe('syncProductsToStripe remaining BOM-Price, plus-space, and error-typed isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('syncs a BOM-prefixed Price header as unit_amount 0, not 1200', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-bom-price-sync-'));
    try {
      const filePath = path.join(dir, 'bom-price.xlsx');
      writeAoa(filePath, [
        ['\uFEFFPrice', 'Name'],
        [12, 'Mug'],
      ]);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 0);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 1200);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Mug');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a plus-space Price as unit_amount NaN, not 2999 cents', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-plus-space-sync-'));
    try {
      const filePath = path.join(dir, 'plus-space.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: 'Mug' },
          { t: 's', v: '+ 29.99' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(Number.isNaN(mockStripe.createdPrices[0]?.unit_amount), true);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 2999);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards Currency $ to prices.create instead of substituting usd', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-currency-dollar-sync-'));
    try {
      const filePath = path.join(dir, 'currency-dollar.xlsx');
      writeCatalog([{ Name: 'Mug', Price: 12, Currency: '$' }], filePath);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.currency, '$');
      assert.notEqual(mockStripe.createdPrices[0]?.currency, 'usd');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates a duplicate when Excel used an error-typed ID, even if the product exists', async () => {
    const mockStripe = createMockStripe();
    mockStripe.retrieveById.prod_live = { id: 'prod_live', name: 'Mug' };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-error-id-sync-'));
    try {
      const filePath = path.join(dir, 'error-id.xlsx');
      writeTypedRow(
        filePath,
        ['ID', 'Name', 'Price'],
        [
          { t: 'e', v: 42, w: '#N/A' },
          { t: 's', v: 'Mug' },
          { t: 'n', v: 12 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.retrieveCalls, []);
      assert.equal(result.updated.length, 0);
      assert.equal(result.created.length, 1);
      assert.notEqual(mockStripe.createdProducts[0]?.id, 'prod_live');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renames an existing product to Unnamed Product when Excel Name is error-typed', async () => {
    const mockStripe = createMockStripe();
    mockStripe.retrieveById.prod_live = { id: 'prod_live', name: 'Mug' };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-error-name-sync-'));
    try {
      const filePath = path.join(dir, 'error-name.xlsx');
      writeTypedRow(
        filePath,
        ['ID', 'Name', 'Price'],
        [
          { t: 's', v: 'prod_live' },
          { t: 'e', v: 42, w: '#N/A' },
          { t: 'n', v: 12 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.retrieveCalls, ['prod_live']);
      assert.equal(result.updated.length, 1);
      assert.equal(result.created.length, 0);
      assert.equal(mockStripe.updatedProducts[0]?.name, 'Unnamed Product');
      assert.notEqual(mockStripe.updatedProducts[0]?.name, '#N/A');
      assert.equal(mockStripe.createdPrices.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs an error-typed Currency as usd instead of throwing mid-parse', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-error-currency-sync-'));
    try {
      const filePath = path.join(dir, 'error-currency.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Currency'],
        [
          { t: 's', v: 'Mug' },
          { t: 'n', v: 12 },
          { t: 'e', v: 42, w: '#N/A' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.currency, 'usd');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Mug');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
