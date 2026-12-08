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
  getProductWithPrices,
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

/**
 * Both Title-Case and lowercase headers present with different non-empty
 * values so Title-Case `||` wins. Distinct from empty-primary fallthrough.
 */
function writeConflictingDualHeaderRow(
  filePath: string,
  values: {
    titleId: string;
    lowerId: string;
    titleName: string;
    lowerName: string;
    titlePrice: number;
    lowerPrice: number;
    titleCurrency: string;
    lowerCurrency: string;
  }
): void {
  writeTypedRow(
    filePath,
    ['ID', 'id', 'Name', 'name', 'Price', 'price', 'Currency', 'currency'],
    [
      { t: 's', v: values.titleId },
      { t: 's', v: values.lowerId },
      { t: 's', v: values.titleName },
      { t: 's', v: values.lowerName },
      { t: 'n', v: values.titlePrice },
      { t: 'n', v: values.lowerPrice },
      { t: 's', v: values.titleCurrency },
      { t: 's', v: values.lowerCurrency },
    ]
  );
}

function createMockStripe() {
  const createdProducts: Array<Record<string, unknown>> = [];
  const createdPrices: Array<Record<string, unknown>> = [];
  const updatedProducts: Array<Record<string, unknown>> = [];
  const retrieveById: Record<string, Record<string, unknown>> = {};
  const retrieveCalls: Array<string | number | boolean> = [];
  const priceListCalls: Array<Record<string, unknown>> = [];
  const priceListByProduct: Record<
    string,
    { data: Array<Record<string, unknown>>; has_more?: boolean }
  > = {};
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
      list: async (params: Record<string, unknown>) => {
        priceListCalls.push(params);
        const productId = String(params.product ?? '');
        return priceListByProduct[productId] ?? { data: [], has_more: false };
      },
    },
  };

  return {
    stripe: stripe as unknown as Stripe,
    createdProducts,
    createdPrices,
    updatedProducts,
    retrieveById,
    retrieveCalls,
    priceListCalls,
    priceListByProduct,
  };
}

const conflictValues = {
  titleId: 'prod_stale',
  lowerId: 'prod_live',
  titleName: 'Stale Mug',
  lowerName: 'Live Mug',
  titlePrice: 12,
  lowerPrice: 99.99,
  titleCurrency: 'USD',
  lowerCurrency: 'eur',
};

describe('parseProductCatalog remaining conflicting-header and currency-fallthrough isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-conflict-header-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps a populated Title-Case ID over a different lowercase id', async () => {
    const filePath = path.join(tmpDir, 'conflict-id.xlsx');
    writeConflictingDualHeaderRow(filePath, conflictValues);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.id, 'prod_stale');
    assert.notEqual(products[0]?.id, 'prod_live');
  });

  it('keeps a populated Title-Case Name over a different lowercase name', async () => {
    const filePath = path.join(tmpDir, 'conflict-name.xlsx');
    writeConflictingDualHeaderRow(filePath, conflictValues);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Stale Mug');
    assert.notEqual(products[0]?.name, 'Live Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
  });

  it('keeps a populated Title-Case Price over a different lowercase price', async () => {
    const filePath = path.join(tmpDir, 'conflict-price.xlsx');
    writeConflictingDualHeaderRow(filePath, conflictValues);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 12);
    assert.notEqual(products[0]?.price, 99.99);
    assert.notEqual(products[0]?.price, 0);
  });

  it('keeps a populated Title-Case Currency over a different lowercase currency', async () => {
    const filePath = path.join(tmpDir, 'conflict-currency.xlsx');
    writeConflictingDualHeaderRow(filePath, conflictValues);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.currency, 'usd');
    assert.notEqual(products[0]?.currency, 'eur');
  });

  it('falls through empty Title-Case Currency to lowercase EUR as eur, not usd', async () => {
    const filePath = path.join(tmpDir, 'empty-currency-fallthrough.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Currency', 'currency'],
      [
        { t: 's', v: 'Mug' },
        { t: 'n', v: 12 },
        { t: 's', v: '' },
        { t: 's', v: 'EUR' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.currency, 'eur');
    assert.notEqual(products[0]?.currency, 'usd');
    assert.notEqual(products[0]?.currency, 'EURO');
    assert.equal(products[0]?.name, 'Mug');
  });
});

describe('syncProductsToStripe remaining conflicting-header and currency-fallthrough isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('updates prod_stale when Title-Case ID wins over lowercase prod_live, and does not create', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-conflict-id-sync-'));
    try {
      const filePath = path.join(dir, 'conflict-id.xlsx');
      writeConflictingDualHeaderRow(filePath, conflictValues);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      mockStripe.retrieveById.prod_stale = { id: 'prod_stale', name: 'Old Stale' };
      mockStripe.retrieveById.prod_live = { id: 'prod_live', name: 'Old Live' };

      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.retrieveCalls, ['prod_stale']);
      assert.equal(result.updated.length, 1);
      assert.equal(result.created.length, 0);
      assert.equal(mockStripe.updatedProducts[0]?.name, 'Stale Mug');
      assert.equal(mockStripe.createdProducts.length, 0);
      assert.equal(mockStripe.createdPrices.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a conflicting Title-Case Price as 1200 cents, not 9999', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-conflict-price-sync-'));
    try {
      const filePath = path.join(dir, 'conflict-price.xlsx');
      writeConflictingDualHeaderRow(filePath, {
        ...conflictValues,
        titleId: '',
        lowerId: '',
      });
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 9999);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Stale Mug');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a conflicting Title-Case Currency as usd, not eur', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-conflict-currency-sync-'));
    try {
      const filePath = path.join(dir, 'conflict-currency.xlsx');
      writeConflictingDualHeaderRow(filePath, {
        ...conflictValues,
        titleId: '',
        lowerId: '',
      });
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.currency, 'usd');
      assert.notEqual(mockStripe.createdPrices[0]?.currency, 'eur');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs empty Title-Case Currency fallthrough as eur, not usd', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-currency-fallthrough-sync-'));
    try {
      const filePath = path.join(dir, 'currency-fallthrough.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Currency', 'currency'],
        [
          { t: 's', v: 'Mug' },
          { t: 'n', v: 12 },
          { t: 's', v: '' },
          { t: 's', v: 'EUR' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.currency, 'eur');
      assert.notEqual(mockStripe.createdPrices[0]?.currency, 'usd');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('getProductWithPrices remaining prices.list pagination isolation', () => {
  it('returns only the first prices.list page when has_more is true, and does not pass limit', async () => {
    const mockStripe = createMockStripe();
    mockStripe.retrieveById.prod_many = { id: 'prod_many', name: 'Many Prices' };
    const firstPage = Array.from({ length: 10 }, (_, index) => ({
      id: `price_${index + 1}`,
      unit_amount: (index + 1) * 100,
      currency: 'usd',
    }));
    mockStripe.priceListByProduct.prod_many = {
      data: firstPage,
      has_more: true,
    };

    const result = await getProductWithPrices(mockStripe.stripe, 'prod_many');

    assert.equal(result.prices.length, 10);
    assert.equal(result.prices[0]?.id, 'price_1');
    assert.equal(result.prices[9]?.id, 'price_10');
    assert.equal(
      result.prices.some((price) => price.id === 'price_11'),
      false
    );
    assert.equal(mockStripe.priceListCalls.length, 1);
    assert.deepEqual(mockStripe.priceListCalls[0], {
      product: 'prod_many',
      active: true,
    });
    assert.equal('limit' in (mockStripe.priceListCalls[0] ?? {}), false);
    assert.equal('starting_after' in (mockStripe.priceListCalls[0] ?? {}), false);
  });
});
