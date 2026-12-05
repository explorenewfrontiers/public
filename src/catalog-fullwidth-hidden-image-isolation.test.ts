import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import XLSX from 'xlsx';
import type Stripe from 'stripe';
import { parseProductCatalog, syncProductsToStripe, type ProductRow } from './catalog.js';

function writeCatalog(rows: Record<string, unknown>[], filePath: string): void {
  const worksheet = XLSX.utils.json_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Products');
  XLSX.writeFile(workbook, filePath);
}

/** Force a typed cell so fullwidth digits, double-minus, errors, and numbers are not coerced. */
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

/** First sheet hidden; second sheet visible. parseProductCatalog always reads SheetNames[0]. */
function writeHiddenFirstSheet(
  filePath: string,
  hiddenRows: unknown[][],
  visibleRows: unknown[][]
): void {
  const hidden = XLSX.utils.aoa_to_sheet(hiddenRows);
  const visible = XLSX.utils.aoa_to_sheet(visibleRows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, hidden, 'Instructions');
  XLSX.utils.book_append_sheet(workbook, visible, 'Catalog');
  workbook.Workbook = {
    Sheets: [{ Hidden: 1 }, { Hidden: 0 }],
  };
  XLSX.writeFile(workbook, filePath);
}

function createMockStripe(options?: { createAlwaysThrows?: boolean }) {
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
        if (options?.createAlwaysThrows) {
          throw new Error('product create rejected');
        }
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

describe('parseProductCatalog remaining fullwidth, hidden-sheet, and image isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-fullwidth-hidden-image-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('yields NaN for a fullwidth Price (２９.９９) instead of parsing 29.99', async () => {
    const filePath = path.join(tmpDir, 'fullwidth-price.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: 'Mug' },
        { t: 's', v: '２９.９９' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(Number.isNaN(products[0]?.price), true);
    assert.notEqual(products[0]?.price, 29.99);
    assert.equal(products[0]?.name, 'Mug');
  });

  it('forwards fullwidth Currency ＵＳＤ as ｕｓｄ instead of usd', async () => {
    const filePath = path.join(tmpDir, 'fullwidth-currency.xlsx');
    writeCatalog([{ Name: 'Mug', Price: 12, Currency: 'ＵＳＤ' }], filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.currency, 'ｕｓｄ');
    assert.notEqual(products[0]?.currency, 'usd');
    assert.equal(products[0]?.price, 12);
  });

  it('yields NaN for a double-minus Price (--29.99) instead of parsing -29.99', async () => {
    const filePath = path.join(tmpDir, 'double-minus-price.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: 'Mug' },
        { t: 's', v: '--29.99' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(Number.isNaN(products[0]?.price), true);
    assert.notEqual(products[0]?.price, -29.99);
    assert.notEqual(products[0]?.price, 29.99);
  });

  it('parses a hidden first sheet and ignores the visible catalog sheet', async () => {
    const filePath = path.join(tmpDir, 'hidden-first-sheet.xlsx');
    writeHiddenFirstSheet(
      filePath,
      [
        ['Name', 'Price'],
        ['HIDDEN_ITEM', 99],
      ],
      [
        ['Name', 'Price'],
        ['VISIBLE_ITEM', 12],
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'HIDDEN_ITEM');
    assert.notEqual(products[0]?.name, 'VISIBLE_ITEM');
    assert.equal(products[0]?.price, 99);
  });

  it('treats an Excel error-typed Image URL as missing, not as the text #N/A', async () => {
    const filePath = path.join(tmpDir, 'error-typed-image.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Image URL'],
      [
        { t: 's', v: 'Mug' },
        { t: 'n', v: 12 },
        { t: 'e', v: 42, w: '#N/A' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.image_url, '');
    assert.notEqual(products[0]?.image_url, '#N/A');
    assert.equal(products[0]?.name, 'Mug');
    assert.equal(products[0]?.price, 12);
  });

  it('keeps a numeric Image URL (date-serial leftover) instead of dropping it', async () => {
    const filePath = path.join(tmpDir, 'numeric-image.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Image URL'],
      [
        { t: 's', v: 'Mug' },
        { t: 'n', v: 12 },
        { t: 'n', v: 44927 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.image_url, 44927);
    assert.notEqual(products[0]?.image_url, '');
    assert.equal(products[0]?.name, 'Mug');
  });
});

describe('syncProductsToStripe remaining fullwidth, hidden-sheet, and image isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('syncs a fullwidth Price as unit_amount NaN, not 2999 cents', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-fullwidth-price-sync-'));
    try {
      const filePath = path.join(dir, 'fullwidth-price.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: 'Mug' },
          { t: 's', v: '２９.９９' },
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

  it('forwards fullwidth Currency ＵＳＤ to prices.create as ｕｓｄ, not usd', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-fullwidth-currency-sync-'));
    try {
      const filePath = path.join(dir, 'fullwidth-currency.xlsx');
      writeCatalog([{ Name: 'Mug', Price: 12, Currency: 'ＵＳＤ' }], filePath);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.currency, 'ｕｓｄ');
      assert.notEqual(mockStripe.createdPrices[0]?.currency, 'usd');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a double-minus Price as unit_amount NaN, not -2999 cents', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-double-minus-sync-'));
    try {
      const filePath = path.join(dir, 'double-minus.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: 'Mug' },
          { t: 's', v: '--29.99' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(Number.isNaN(mockStripe.createdPrices[0]?.unit_amount), true);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, -2999);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 2999);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs the hidden first sheet (HIDDEN_ITEM) and does not create VISIBLE_ITEM', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-hidden-sheet-sync-'));
    try {
      const filePath = path.join(dir, 'hidden-first.xlsx');
      writeHiddenFirstSheet(
        filePath,
        [
          ['Name', 'Price'],
          ['HIDDEN_ITEM', 99],
        ],
        [
          ['Name', 'Price'],
          ['VISIBLE_ITEM', 12],
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'HIDDEN_ITEM');
      assert.notEqual(mockStripe.createdProducts[0]?.name, 'VISIBLE_ITEM');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 9900);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits images when Excel Image URL is error-typed, instead of sending #N/A', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-error-image-sync-'));
    try {
      const filePath = path.join(dir, 'error-image.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Image URL'],
        [
          { t: 's', v: 'Mug' },
          { t: 'n', v: 12 },
          { t: 'e', v: 42, w: '#N/A' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts[0]?.images, undefined);
      assert.notDeepEqual(mockStripe.createdProducts[0]?.images, ['#N/A']);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards a numeric Image URL to Stripe images instead of omitting it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-numeric-image-sync-'));
    try {
      const filePath = path.join(dir, 'numeric-image.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Image URL'],
        [
          { t: 's', v: 'Mug' },
          { t: 'n', v: 12 },
          { t: 'n', v: 44927 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.createdProducts[0]?.images, [44927]);
      assert.notEqual(mockStripe.createdProducts[0]?.images, undefined);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries products.create in the outer catch then aborts remaining rows when both throws', async () => {
    const mockStripe = createMockStripe({ createAlwaysThrows: true });
    const products: ProductRow[] = [
      { name: 'First', price: 10, currency: 'usd' },
      { name: 'Second', price: 20, currency: 'usd' },
    ];

    await assert.rejects(
      () => syncProductsToStripe(products, mockStripe.stripe),
      /product create rejected/
    );

    // No-id path create throws, then the outer catch creates again and throws —
    // two attempts for First, Second never reached. Distinct from ID-path
    // retrieve-miss fallback (one create) and price-fail-then-fallback abort.
    assert.equal(mockStripe.createCalls.length, 2);
    assert.equal(mockStripe.createCalls[0]?.name, 'First');
    assert.equal(mockStripe.createCalls[1]?.name, 'First');
    assert.equal(mockStripe.createdProducts.length, 0);
    assert.equal(mockStripe.createdPrices.length, 0);
  });
});
