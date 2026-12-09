import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import XLSX from 'xlsx';
import type Stripe from 'stripe';
import { parseProductCatalog, syncProductsToStripe } from './catalog.js';

function writeTypedRow(
  filePath: string,
  headers: string[],
  cells: Array<{ t: 's' | 'n' | 'b'; v: string | number | boolean }>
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

describe('parseProductCatalog remaining interval/active/lookup isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-interval-active-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores Interval / Billing Period / recurring columns and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'interval.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Interval', 'Billing Period', 'recurring'],
      [
        { t: 's', v: 'Monthly Mug Club' },
        { t: 'n', v: 12 },
        { t: 's', v: 'month' },
        { t: 's', v: 'year' },
        { t: 'b', v: true },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Monthly Mug Club');
    assert.equal(products[0]?.price, 12);
    assert.equal('recurring' in (products[0] ?? {}), false);
    assert.equal('interval' in (products[0] ?? {}), false);
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.notEqual(products[0]?.price, 0);
  });

  it('ignores boolean Published false / Active false and still parses a sellable row', async () => {
    const filePath = path.join(tmpDir, 'unpublished.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Published', 'Active'],
      [
        { t: 's', v: 'Draft Mug' },
        { t: 'n', v: 24 },
        { t: 'b', v: false },
        { t: 'b', v: false },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Draft Mug');
    assert.equal(products[0]?.price, 24);
    assert.equal('active' in (products[0] ?? {}), false);
    assert.equal('published' in (products[0] ?? {}), false);
  });

  it('ignores Status archived and Lookup Key, keeping SKU only from the SKU column', async () => {
    const filePath = path.join(tmpDir, 'status-lookup.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Status', 'SKU', 'Lookup Key'],
      [
        { t: 's', v: 'Retired Mug' },
        { t: 'n', v: 9 },
        { t: 's', v: 'archived' },
        { t: 's', v: 'MUG-1' },
        { t: 's', v: 'mug_lookup' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Retired Mug');
    assert.equal(products[0]?.price, 9);
    assert.equal(products[0]?.sku, 'MUG-1');
    assert.notEqual(products[0]?.sku, 'mug_lookup');
    assert.equal('lookup_key' in (products[0] ?? {}), false);
    assert.equal('status' in (products[0] ?? {}), false);
  });
});

describe('syncProductsToStripe remaining interval/active/lookup isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('mints a one-time price with no recurring even when Excel Interval is month', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-interval-sync-'));
    try {
      const filePath = path.join(dir, 'interval.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Interval', 'Currency'],
        [
          { t: 's', v: 'Monthly Mug Club' },
          { t: 'n', v: 12 },
          { t: 's', v: 'month' },
          { t: 's', v: 'usd' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
      assert.equal(mockStripe.createdPrices[0]?.currency, 'usd');
      assert.equal('recurring' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('interval' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Monthly Mug Club');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates an active product even when Excel Published and Active are false', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-unpublished-sync-'));
    try {
      const filePath = path.join(dir, 'unpublished.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Published', 'Active'],
        [
          { t: 's', v: 'Draft Mug' },
          { t: 'n', v: 24 },
          { t: 'b', v: false },
          { t: 'b', v: false },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Draft Mug');
      assert.equal('active' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 2400);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves an existing live product active when Excel Status is archived', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-status-sync-'));
    try {
      const filePath = path.join(dir, 'status.xlsx');
      writeTypedRow(
        filePath,
        ['ID', 'Name', 'Price', 'Status'],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Retired Mug' },
          { t: 'n', v: 9 },
          { t: 's', v: 'archived' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      mockStripe.retrieveById.prod_live = {
        id: 'prod_live',
        name: 'Live Mug',
        active: true,
      };

      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(result.updated.length, 1);
      assert.equal(result.created.length, 0);
      assert.equal(mockStripe.updatedProducts[0]?.name, 'Retired Mug');
      assert.equal('active' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdPrices.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes SKU to price metadata and omits lookup_key even when Lookup Key is set', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-lookup-sync-'));
    try {
      const filePath = path.join(dir, 'lookup.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'SKU', 'Lookup Key'],
        [
          { t: 's', v: 'Mug' },
          { t: 'n', v: 12 },
          { t: 's', v: 'MUG-1' },
          { t: 's', v: 'mug_lookup' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.createdPrices[0]?.metadata, { sku: 'MUG-1' });
      assert.equal('lookup_key' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.notEqual(mockStripe.createdPrices[0]?.lookup_key, 'mug_lookup');
      assert.notEqual(mockStripe.createdPrices[0]?.lookup_key, 'MUG-1');
      assert.equal('default_price_data' in (mockStripe.createdProducts[0] ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
