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
  getStripeProducts,
} from './catalog.js';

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
  let lastProductListParams: Record<string, unknown> | undefined;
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
      list: async (params: Record<string, unknown>) => {
        lastProductListParams = params;
        return { data: Object.values(retrieveById) };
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
    get lastProductListParams() {
      return lastProductListParams;
    },
  };
}

describe('parseProductCatalog remaining zwsp-date, padded-price, and whitespace-SKU isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-zwsp-date-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('yields NaN for a zero-width-space-prefixed Price instead of parsing 29.99', async () => {
    const filePath = path.join(tmpDir, 'zwsp-prefix-price.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: 'Hidden' },
        { t: 's', v: '\u200b29.99' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Hidden');
    assert.equal(Number.isNaN(products[0]?.price), true);
    assert.notEqual(products[0]?.price, 29.99);
  });

  it('parses an ISO date-string Price (2026-12-02) as 2026 dollars, not a date serial', async () => {
    const filePath = path.join(tmpDir, 'iso-date-price.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: 'Dated' },
        { t: 's', v: '2026-12-02' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 2026);
    assert.equal(Number.isNaN(products[0]?.price), false);
  });

  it('parses a clock-string Price (12:30) as 12 dollars, not a time serial', async () => {
    const filePath = path.join(tmpDir, 'clock-price.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: 'Timed' },
        { t: 's', v: '12:30' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 12);
    assert.notEqual(products[0]?.price, 0.5);
  });

  it('parses an ASCII-padded Price ( 29.99 ) as 29.99 instead of NaN', async () => {
    const filePath = path.join(tmpDir, 'padded-price.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: 'Padded' },
        { t: 's', v: ' 29.99 ' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 29.99);
    assert.equal(Number.isNaN(products[0]?.price), false);
  });

  it('keeps a whitespace-only SKU instead of dropping it like numeric 0', async () => {
    const filePath = path.join(tmpDir, 'whitespace-sku.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'SKU'],
      [
        { t: 's', v: 'Mug' },
        { t: 'n', v: 12 },
        { t: 's', v: '   ' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.sku, '   ');
    assert.equal(products[0]?.metadata?.sku, '   ');
    assert.notEqual(products[0]?.sku, '');
  });
});

describe('syncProductsToStripe remaining zwsp-date, padded-price, and whitespace-SKU isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('syncs a zero-width-space-prefixed Price as unit_amount NaN, not 2999', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-zwsp-price-sync-'));
    try {
      const filePath = path.join(dir, 'zwsp-price.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: 'Hidden' },
          { t: 's', v: '\u200b29.99' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(Number.isNaN(mockStripe.createdPrices[0]?.unit_amount), true);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Hidden');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs an ISO date-string Price as unit_amount 202600 ($2026), not a ~$45k serial', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-iso-date-sync-'));
    try {
      const filePath = path.join(dir, 'iso-date.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: 'Dated' },
          { t: 's', v: '2026-12-02' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 202600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a clock-string Price as unit_amount 1200 ($12), not 50 cents from a 0.5 serial', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-clock-sync-'));
    try {
      const filePath = path.join(dir, 'clock.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: 'Timed' },
          { t: 's', v: '12:30' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs an ASCII-padded Price as unit_amount 2999, not NaN', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-padded-price-sync-'));
    try {
      const filePath = path.join(dir, 'padded-price.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: 'Padded' },
          { t: 's', v: ' 29.99 ' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 2999);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends a whitespace-only SKU to Stripe metadata instead of dropping it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-ws-sku-sync-'));
    try {
      const filePath = path.join(dir, 'ws-sku.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'SKU'],
        [
          { t: 's', v: 'Mug' },
          { t: 'n', v: 12 },
          { t: 's', v: '   ' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(
        (mockStripe.createdProducts[0]?.metadata as Record<string, unknown> | undefined)?.sku,
        '   '
      );
      const priceMetadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, unknown>
        | undefined;
      assert.equal(priceMetadata?.sku, '   ');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('getStripeProducts remaining default-limit isolation', () => {
  it('uses limit 100 when the caller omits the second argument', async () => {
    const mockStripe = createMockStripe();
    await getStripeProducts(mockStripe.stripe);
    assert.deepEqual(mockStripe.lastProductListParams, { limit: 100, active: true });
  });
});
