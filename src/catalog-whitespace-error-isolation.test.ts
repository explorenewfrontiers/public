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
  type ProductRow,
} from './catalog.js';

function writeCatalog(rows: Record<string, unknown>[], filePath: string): void {
  const worksheet = XLSX.utils.json_to_sheet(rows);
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
  const updateCalls: Array<string> = [];
  const createCalls: Array<Record<string, unknown>> = [];
  let lastPriceListParams: Record<string, unknown> | undefined;
  let productSeq = 0;
  let updateError: Error | undefined;
  let priceCreateError: Error | undefined;
  let priceListError: Error | undefined;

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
        updateCalls.push(id);
        if (updateError) {
          const error = updateError;
          updateError = undefined;
          throw error;
        }
        const updated = { id, ...data };
        updatedProducts.push(updated);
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
      list: async (params: Record<string, unknown>) => {
        lastPriceListParams = params;
        if (priceListError) {
          const error = priceListError;
          priceListError = undefined;
          throw error;
        }
        return { data: [] };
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
    updateCalls,
    createCalls,
    get lastPriceListParams() {
      return lastPriceListParams;
    },
    failNextUpdate(error: Error) {
      updateError = error;
    },
    failNextPriceCreate(error: Error) {
      priceCreateError = error;
    },
    failNextPriceList(error: Error) {
      priceListError = error;
    },
  };
}

describe('parseProductCatalog remaining whitespace-identity, plus, and error-text isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-ws-error-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps a whitespace-only ID as the retrieve key instead of dropping it', async () => {
    const filePath = path.join(tmpDir, 'whitespace-id.xlsx');
    writeCatalog([{ ID: '   ', Name: 'Mug', Price: 12 }], filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.id, '   ');
    assert.notEqual(products[0]?.id, '');
    assert.equal(products[0]?.name, 'Mug');
  });

  it('forwards a whitespace-only Currency instead of falling through to usd', async () => {
    const filePath = path.join(tmpDir, 'whitespace-currency.xlsx');
    writeCatalog([{ Name: 'Mug', Price: 12, Currency: '   ' }], filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.currency, '   ');
    assert.notEqual(products[0]?.currency, 'usd');
  });

  it('parses a leading-plus Price (+29.99) as 29.99 instead of NaN', async () => {
    const filePath = path.join(tmpDir, 'leading-plus-price.xlsx');
    writeCatalog([{ Name: 'Tagged', Price: '+29.99' }], filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 29.99);
    assert.equal(Number.isNaN(products[0]?.price), false);
  });

  it('yields NaN for a text #REF! Price instead of treating it as a missing $0 cell', async () => {
    const filePath = path.join(tmpDir, 'text-ref-price.xlsx');
    writeCatalog([{ Name: 'Broken', Price: '#REF!' }], filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Broken');
    assert.equal(Number.isNaN(products[0]?.price), true);
    assert.notEqual(products[0]?.price, 0);
  });
});

describe('syncProductsToStripe remaining whitespace-identity, plus, and update-price abort', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('uses a whitespace-only Excel ID as the Stripe retrieve key', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-ws-id-sync-'));
    try {
      const filePath = path.join(dir, 'ws-id.xlsx');
      writeCatalog([{ ID: '   ', Name: 'Mug', Price: 12 }], filePath);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.retrieveCalls, ['   ']);
      assert.equal(result.updated.length, 0);
      assert.equal(result.created.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards a whitespace-only Currency to prices.create instead of usd', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-ws-currency-sync-'));
    try {
      const filePath = path.join(dir, 'ws-currency.xlsx');
      writeCatalog([{ Name: 'Mug', Price: 12, Currency: '   ' }], filePath);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.currency, '   ');
      assert.notEqual(mockStripe.createdPrices[0]?.currency, 'usd');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a leading-plus Price as unit_amount 2999, not NaN', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-plus-sync-'));
    try {
      const filePath = path.join(dir, 'plus.xlsx');
      writeCatalog([{ Name: 'Tagged', Price: '+29.99' }], filePath);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 2999);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a text #REF! Price as unit_amount NaN, not a free $0 product', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-text-ref-sync-'));
    try {
      const filePath = path.join(dir, 'text-ref.xlsx');
      writeCatalog([{ Name: 'Broken', Price: '#REF!' }], filePath);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(Number.isNaN(mockStripe.createdPrices[0]?.unit_amount), true);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Broken');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts later rows when update fails and fallback prices.create throws, leaving a duplicate orphan', async () => {
    const mockStripe = createMockStripe();
    mockStripe.retrieveById.prod_live = { id: 'prod_live', name: 'Original' };
    mockStripe.failNextUpdate(new Error('update rejected'));
    mockStripe.failNextPriceCreate(new Error('price create rejected'));

    const products: ProductRow[] = [
      { id: 'prod_live', name: 'First', price: 10, currency: 'usd' },
      { name: 'Second', price: 20, currency: 'usd' },
    ];

    await assert.rejects(
      () => syncProductsToStripe(products, mockStripe.stripe),
      /price create rejected/
    );

    // Retrieve succeeded, update failed, outer catch minted a new product, then
    // prices.create threw with no inner try — later rows never run.
    assert.deepEqual(mockStripe.retrieveCalls, ['prod_live']);
    assert.deepEqual(mockStripe.updateCalls, ['prod_live']);
    assert.equal(mockStripe.updatedProducts.length, 0);
    assert.equal(mockStripe.retrieveById.prod_live?.name, 'Original');
    assert.equal(mockStripe.createdProducts.length, 1);
    assert.equal(mockStripe.createdProducts[0]?.name, 'First');
    assert.notEqual(mockStripe.createdProducts[0]?.id, 'prod_live');
    assert.equal(mockStripe.createdPrices.length, 0);
    assert.equal(mockStripe.createCalls.length, 1);
  });
});

describe('getProductWithPrices remaining prices.list isolation', () => {
  it('propagates a prices.list error after a successful retrieve instead of returning an empty price list', async () => {
    const mockStripe = createMockStripe();
    mockStripe.retrieveById.prod_live = { id: 'prod_live', name: 'Trail Tent' };
    mockStripe.failNextPriceList(new Error('prices list rejected'));

    await assert.rejects(
      () => getProductWithPrices(mockStripe.stripe, 'prod_live'),
      /prices list rejected/
    );

    assert.deepEqual(mockStripe.retrieveCalls, ['prod_live']);
    assert.deepEqual(mockStripe.lastPriceListParams, {
      product: 'prod_live',
      active: true,
    });
  });
});
