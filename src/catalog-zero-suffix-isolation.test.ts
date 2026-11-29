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
  let lastProductListParams: Record<string, unknown> | undefined;
  let productSeq = 0;
  let productListError: Error | undefined;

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
        if (productListError) {
          throw productListError;
        }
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
    failProductList(error: Error) {
      productListError = error;
    },
  };
}

describe('parseProductCatalog remaining zero-coercion and suffix isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-zero-suffix-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps a text ID of "0" as the retrieve key instead of dropping it like numeric 0', async () => {
    const filePath = path.join(tmpDir, 'text-zero-id.xlsx');
    writeTypedRow(
      filePath,
      ['ID', 'Name', 'Price'],
      [
        { t: 's', v: '0' },
        { t: 's', v: 'Zero Id' },
        { t: 'n', v: 12 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.id, '0');
    assert.notEqual(products[0]?.id, '');
    assert.equal(products[0]?.name, 'Zero Id');
  });

  it('keeps a text Name of "0" instead of substituting Unnamed Product', async () => {
    const filePath = path.join(tmpDir, 'text-zero-name.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: '0' },
        { t: 'n', v: 12 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, '0');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
  });

  it('falls through a numeric Currency of 0 to usd and still parses later rows', async () => {
    const filePath = path.join(tmpDir, 'numeric-currency-zero.xlsx');
    writeAoa(filePath, [
      ['Name', 'Price', 'Currency'],
      ['Mug', 12, 0],
      ['Tent', 89.99, 'eur'],
    ]);

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 2);
    assert.equal(products[0]?.name, 'Mug');
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[1]?.name, 'Tent');
    assert.equal(products[1]?.currency, 'eur');
  });

  it('forwards a text Currency of "0" instead of mapping it to usd', async () => {
    const filePath = path.join(tmpDir, 'text-currency-zero.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Currency'],
      [
        { t: 's', v: 'Mug' },
        { t: 'n', v: 12 },
        { t: 's', v: '0' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.currency, '0');
    assert.notEqual(products[0]?.currency, 'usd');
  });

  it('parses a dollar-suffixed Price (29.99$) as 29.99 instead of NaN', async () => {
    const filePath = path.join(tmpDir, 'dollar-suffix.xlsx');
    writeCatalog([{ Name: 'Mug', Price: '29.99$' }], filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 29.99);
  });

  it('parses a percent-suffixed Price (12.5%) as 12.5 dollars, not 12.5 cents', async () => {
    const filePath = path.join(tmpDir, 'percent-suffix.xlsx');
    writeCatalog([{ Name: 'Discounted', Price: '12.5%' }], filePath);

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 12.5);
  });

  it('forwards a protocol-relative Image URL instead of dropping or absolutizing it', async () => {
    const filePath = path.join(tmpDir, 'protocol-relative-image.xlsx');
    writeCatalog(
      [{ Name: 'Mug', Price: 8, 'Image URL': '//cdn.example.com/mug.png' }],
      filePath
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.image_url, '//cdn.example.com/mug.png');
  });
});

describe('syncProductsToStripe remaining zero-coercion and suffix isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('uses a text ID of "0" as the Stripe retrieve key', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-text-zero-id-sync-'));
    try {
      const filePath = path.join(dir, 'text-zero-id.xlsx');
      writeTypedRow(
        filePath,
        ['ID', 'Name', 'Price'],
        [
          { t: 's', v: '0' },
          { t: 's', v: 'Zero Id' },
          { t: 'n', v: 12 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.retrieveCalls, ['0']);
      assert.equal(result.updated.length, 0);
      assert.equal(result.created.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a text Name of "0" as-is, not Unnamed Product', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-text-zero-name-sync-'));
    try {
      const filePath = path.join(dir, 'text-zero-name.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: '0' },
          { t: 'n', v: 12 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts[0]?.name, '0');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a numeric Currency of 0 as usd instead of throwing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-currency-zero-sync-'));
    try {
      const filePath = path.join(dir, 'currency-zero.xlsx');
      writeAoa(filePath, [
        ['Name', 'Price', 'Currency'],
        ['Mug', 12, 0],
      ]);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.currency, 'usd');
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards Currency "0" to prices.create, which Stripe will reject', async () => {
    const mockStripe = createMockStripe();
    await syncProductsToStripe(
      [{ name: 'Mug', price: 12, currency: '0' }],
      mockStripe.stripe
    );

    assert.equal(mockStripe.createdPrices[0]?.currency, '0');
  });

  it('syncs a dollar-suffixed Price as unit_amount 2999', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-dollar-suffix-sync-'));
    try {
      const filePath = path.join(dir, 'dollar-suffix.xlsx');
      writeCatalog([{ Name: 'Mug', Price: '29.99$' }], filePath);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 2999);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs a 12.5% Price as unit_amount 1250 (100x vs Excel percent 0.125)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-percent-suffix-sync-'));
    try {
      const filePath = path.join(dir, 'percent-suffix.xlsx');
      writeCatalog([{ Name: 'Discounted', Price: '12.5%' }], filePath);
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1250);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uploads a protocol-relative Image URL as images[0]', async () => {
    const mockStripe = createMockStripe();
    await syncProductsToStripe(
      [
        {
          name: 'Mug',
          price: 8,
          currency: 'usd',
          image_url: '//cdn.example.com/mug.png',
        },
      ],
      mockStripe.stripe
    );

    assert.deepEqual(mockStripe.createdProducts[0]?.images, [
      '//cdn.example.com/mug.png',
    ]);
  });

  it('does not stamp a missing Excel ID onto products.create, so a second sync duplicates', async () => {
    const mockStripe = createMockStripe();
    const products: ProductRow[] = [
      { id: 'prod_excel', name: 'Mug', price: 12, currency: 'usd' },
    ];

    const first = await syncProductsToStripe(products, mockStripe.stripe);
    const second = await syncProductsToStripe(products, mockStripe.stripe);

    assert.deepEqual(mockStripe.retrieveCalls, ['prod_excel', 'prod_excel']);
    assert.equal(first.created.length, 1);
    assert.equal(second.created.length, 1);
    assert.equal(mockStripe.createdProducts.length, 2);
    assert.equal(mockStripe.createCalls.every((call) => call.id === undefined), true);
    assert.deepEqual(
      mockStripe.createdProducts.map((product) => product.id),
      ['prod_1', 'prod_2']
    );
    assert.notEqual(mockStripe.createdProducts[0]?.id, 'prod_excel');
  });
});

describe('getStripeProducts list-throw isolation', () => {
  it('propagates a products.list error instead of returning an empty catalog', async () => {
    const mockStripe = createMockStripe();
    mockStripe.failProductList(new Error('products list failed'));

    await assert.rejects(
      () => getStripeProducts(mockStripe.stripe, 20),
      /products list failed/
    );
    assert.deepEqual(mockStripe.lastProductListParams, { limit: 20, active: true });
  });
});
