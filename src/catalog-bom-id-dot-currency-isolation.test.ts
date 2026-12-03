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

/** Force a string cell so Excel-style blanks and leading-dot prices are not coerced. */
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
  };
}

describe('parseProductCatalog remaining BOM-ID, leading-dot, and blank-currency isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-bom-dot-currency-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('treats a BOM-prefixed ID header as missing, so the Stripe id is dropped', async () => {
    const filePath = path.join(tmpDir, 'bom-id-header.xlsx');
    writeAoa(filePath, [
      ['\uFEFFID', 'Name', 'Price'],
      ['prod_live', 'Mug', 12],
    ]);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.id, '');
    assert.notEqual(products[0]?.id, 'prod_live');
    assert.equal(products[0]?.name, 'Mug');
    assert.equal(products[0]?.price, 12);
  });

  it('parses a leading-dot Price (.99) as 99 cents, not NaN', async () => {
    const filePath = path.join(tmpDir, 'leading-dot-price.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: 'Sticker' },
        { t: 's', v: '.99' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 0.99);
    assert.equal(Number.isNaN(products[0]?.price), false);
  });

  it('yields NaN for a leading-comma Price (,99) instead of parsing 99 cents', async () => {
    const filePath = path.join(tmpDir, 'leading-comma-price.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: 'Sticker' },
        { t: 's', v: ',99' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(Number.isNaN(products[0]?.price), true);
    assert.notEqual(products[0]?.price, 0.99);
  });

  it('falls through a blank Currency to usd instead of forwarding an empty code', async () => {
    const filePath = path.join(tmpDir, 'blank-currency.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Currency'],
      [
        { t: 's', v: 'Mug' },
        { t: 'n', v: 12 },
        { t: 's', v: '' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.currency, 'usd');
    assert.notEqual(products[0]?.currency, '');
  });

  it('lowercases Currency EUR to eur instead of forwarding EURO-style euro', async () => {
    const filePath = path.join(tmpDir, 'eur-currency.xlsx');
    writeCatalog([{ Name: 'Mug', Price: 12, Currency: 'EUR' }], filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.currency, 'eur');
    assert.notEqual(products[0]?.currency, 'EUR');
    assert.notEqual(products[0]?.currency, 'euro');
  });

  it('treats an empty Name as missing, so the row becomes Unnamed Product', async () => {
    const filePath = path.join(tmpDir, 'empty-name.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: '' },
        { t: 'n', v: 12 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Unnamed Product');
    assert.notEqual(products[0]?.name, '');
  });
});

describe('syncProductsToStripe remaining BOM-ID, leading-dot, and blank-currency isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('creates a duplicate when Excel used a BOM-prefixed ID header, even if the product exists', async () => {
    const mockStripe = createMockStripe();
    mockStripe.retrieveById.prod_live = { id: 'prod_live', name: 'Mug' };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-bom-id-sync-'));
    try {
      const filePath = path.join(dir, 'bom-id.xlsx');
      writeAoa(filePath, [
        ['\uFEFFID', 'Name', 'Price'],
        ['prod_live', 'Mug', 12],
      ]);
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

  it('syncs a leading-dot Price as unit_amount 99, not NaN', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-leading-dot-sync-'));
    try {
      const filePath = path.join(dir, 'leading-dot.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: 'Sticker' },
          { t: 's', v: '.99' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 99);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a leading-comma Price as unit_amount NaN, not 99 cents', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-leading-comma-sync-'));
    try {
      const filePath = path.join(dir, 'leading-comma.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: 'Sticker' },
          { t: 's', v: ',99' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(Number.isNaN(mockStripe.createdPrices[0]?.unit_amount), true);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 99);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a blank Currency as usd instead of forwarding an empty code', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-blank-currency-sync-'));
    try {
      const filePath = path.join(dir, 'blank-currency.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Currency'],
        [
          { t: 's', v: 'Mug' },
          { t: 'n', v: 12 },
          { t: 's', v: '' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.currency, 'usd');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards Currency EUR as eur, which Stripe accepts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-eur-sync-'));
    try {
      const filePath = path.join(dir, 'eur.xlsx');
      writeCatalog([{ Name: 'Mug', Price: 12, Currency: 'EUR' }], filePath);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.currency, 'eur');
      assert.notEqual(mockStripe.createdPrices[0]?.currency, 'EUR');
      assert.notEqual(mockStripe.createdPrices[0]?.currency, 'euro');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs an empty Name as Unnamed Product, not a blank Stripe name', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-empty-name-sync-'));
    try {
      const filePath = path.join(dir, 'empty-name.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: '' },
          { t: 'n', v: 12 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts[0]?.name, 'Unnamed Product');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
