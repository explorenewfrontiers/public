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

describe('parseProductCatalog remaining currency-options/descriptor/url isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-cur-desc-url-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores Price EUR / Price GBP / Presentment Price and keeps the USD list Price', async () => {
    const filePath = path.join(tmpDir, 'currency-options.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Currency', 'Price EUR', 'Price GBP', 'Presentment Price'],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'usd' },
        { t: 'n', v: 9.5 },
        { t: 'n', v: 8 },
        { t: 'n', v: 9.5 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.equal(products[0]?.currency, 'usd');
    assert.notEqual(products[0]?.price, 9.5);
    assert.notEqual(products[0]?.price, 8);
    assert.notEqual(products[0]?.currency, 'eur');
    assert.notEqual(products[0]?.currency, 'gbp');
    assert.equal('currency_options' in (products[0] ?? {}), false);
    assert.equal('price_eur' in (products[0] ?? {}), false);
    assert.equal('price_gbp' in (products[0] ?? {}), false);
    assert.equal('presentment_price' in (products[0] ?? {}), false);
  });

  it('ignores Statement Descriptor / statement_descriptor / Card Statement', async () => {
    const filePath = path.join(tmpDir, 'statement-descriptor.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Statement Descriptor', 'statement_descriptor', 'Card Statement'],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'ACME*MUG' },
        { t: 's', v: 'ACME*MUG' },
        { t: 's', v: 'ACME' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'ACME*MUG');
    assert.notEqual(products[0]?.name, 'ACME');
    assert.equal('statement_descriptor' in (products[0] ?? {}), false);
    assert.equal('card_statement' in (products[0] ?? {}), false);
    assert.equal('statement_descriptor' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores URL / Product URL / url_key / Permalink and still reads Image URL', async () => {
    const filePath = path.join(tmpDir, 'product-url.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Image URL', 'URL', 'Product URL', 'url_key', 'Permalink'],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'https://cdn.example.com/mug.jpg' },
        { t: 's', v: 'https://shop.example.com/products/mug' },
        { t: 's', v: 'https://shop.example.com/p/mug' },
        { t: 's', v: 'ceramic-mug' },
        { t: 's', v: '/products/mug' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.equal(products[0]?.image_url, 'https://cdn.example.com/mug.jpg');
    assert.notEqual(products[0]?.image_url, 'https://shop.example.com/products/mug');
    assert.notEqual(products[0]?.name, 'ceramic-mug');
    assert.equal('url' in (products[0] ?? {}), false);
    assert.equal('product_url' in (products[0] ?? {}), false);
    assert.equal('url_key' in (products[0] ?? {}), false);
    assert.equal('permalink' in (products[0] ?? {}), false);
    assert.equal('url' in (products[0]?.metadata ?? {}), false);
  });
});

describe('syncProductsToStripe remaining currency-options/descriptor/url isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('mints a USD-only 1000-cent price with no currency_options for Price EUR 9.50 / Price GBP 8', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-cur-sync-'));
    try {
      const filePath = path.join(dir, 'currency-options.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Currency', 'Price EUR', 'Price GBP'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'usd' },
          { t: 'n', v: 9.5 },
          { t: 'n', v: 8 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal(mockStripe.createdPrices[0]?.currency, 'usd');
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 950);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 800);
      assert.notEqual(mockStripe.createdPrices[0]?.currency, 'eur');
      assert.equal('currency_options' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits statement_descriptor so card statements do not get the Excel ACME*MUG text', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-desc-sync-'));
    try {
      const filePath = path.join(dir, 'statement-descriptor.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Statement Descriptor', 'Card Statement'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'ACME*MUG' },
          { t: 's', v: 'ACME' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal('statement_descriptor' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdProducts[0] as { statement_descriptor?: string })?.statement_descriptor,
        'ACME*MUG'
      );
      const metadata = mockStripe.createdProducts[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('statement_descriptor' in (metadata ?? {}), false);
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('statement_descriptor' in (mockStripe.createdPrices[0] ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits url so a Magento url_key / Woo permalink still mints without a Stripe product URL', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-url-sync-'));
    try {
      const filePath = path.join(dir, 'product-url.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Image URL', 'URL', 'Product URL', 'url_key'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'https://cdn.example.com/mug.jpg' },
          { t: 's', v: 'https://shop.example.com/products/mug' },
          { t: 's', v: 'https://shop.example.com/p/mug' },
          { t: 's', v: 'ceramic-mug' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.deepEqual(mockStripe.createdProducts[0]?.images, [
        'https://cdn.example.com/mug.jpg',
      ]);
      assert.equal('url' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdProducts[0] as { url?: string })?.url,
        'https://shop.example.com/products/mug'
      );
      assert.notEqual(
        (mockStripe.createdProducts[0] as { url?: string })?.url,
        'ceramic-mug'
      );
      const metadata = mockStripe.createdProducts[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('url' in (metadata ?? {}), false);
      assert.equal('url_key' in (metadata ?? {}), false);
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits currency_options, statement_descriptor, and url', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-cur-update-'));
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'Currency',
          'Price EUR',
          'Statement Descriptor',
          'URL',
          'url_key',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 9.5 },
          { t: 's', v: 'usd' },
          { t: 'n', v: 9.5 },
          { t: 's', v: 'ACME*MUG' },
          { t: 's', v: 'https://shop.example.com/products/mug' },
          { t: 's', v: 'ceramic-mug' },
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
      assert.equal('statement_descriptor' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('url' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.updatedProducts[0] as { statement_descriptor?: string })
          ?.statement_descriptor,
        'ACME*MUG'
      );
      assert.equal(mockStripe.createdPrices.length, 0);
      assert.equal(mockStripe.createdProducts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
