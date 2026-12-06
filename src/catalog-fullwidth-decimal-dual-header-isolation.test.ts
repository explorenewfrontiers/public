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

/** Force a typed cell so fullwidth punctuation, booleans, and zeros are not coerced. */
function writeTypedRow(
  filePath: string,
  headers: string[],
  cells: Array<{ t: 's' | 'n' | 'e' | 'b'; v: string | number | boolean; w?: string }>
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

/**
 * Both Title-Case and lowercase headers present. Empty Title-Case cells are
 * written as '' so `||` fallthrough is distinct from a missing column.
 */
function writeDualHeaderRow(
  filePath: string,
  values: {
    id?: string;
    name?: string;
    price?: number | string;
    imageUrl?: string;
  }
): void {
  const headers = ['ID', 'id', 'Name', 'name', 'Price', 'price', 'Image URL', 'image_url'];
  const worksheet = XLSX.utils.aoa_to_sheet([headers]);
  const cells: Array<{ t: 's' | 'n'; v: string | number }> = [
    { t: 's', v: '' },
    { t: 's', v: values.id ?? '' },
    { t: 's', v: '' },
    { t: 's', v: values.name ?? '' },
    { t: 's', v: '' },
    typeof values.price === 'number' ? { t: 'n', v: values.price } : { t: 's', v: values.price ?? '' },
    { t: 's', v: '' },
    { t: 's', v: values.imageUrl ?? '' },
  ];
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

describe('parseProductCatalog remaining fullwidth-decimal, image, and dual-header isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-fullwidth-decimal-dual-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses a fullwidth-decimal Price (29．99) as 29, not 29.99 and not NaN', async () => {
    const filePath = path.join(tmpDir, 'fullwidth-decimal-price.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price'],
      [
        { t: 's', v: 'Mug' },
        { t: 's', v: '29．99' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.price, 29);
    assert.notEqual(products[0]?.price, 29.99);
    assert.equal(Number.isNaN(products[0]?.price), false);
    assert.equal(products[0]?.name, 'Mug');
  });

  it('keeps a boolean Image URL true instead of dropping it', async () => {
    const filePath = path.join(tmpDir, 'boolean-image-true.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Image URL'],
      [
        { t: 's', v: 'Mug' },
        { t: 'n', v: 12 },
        { t: 'b', v: true },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.image_url, true);
    assert.notEqual(products[0]?.image_url, '');
    assert.equal(products[0]?.name, 'Mug');
    assert.equal(products[0]?.price, 12);
  });

  it('treats a numeric Image URL 0 as missing via ||, not as 0', async () => {
    const filePath = path.join(tmpDir, 'numeric-image-zero.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Image URL'],
      [
        { t: 's', v: 'Mug' },
        { t: 'n', v: 12 },
        { t: 'n', v: 0 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.image_url, '');
    assert.notEqual(products[0]?.image_url, 0);
    assert.notEqual(products[0]?.image_url, 44927);
    assert.equal(products[0]?.name, 'Mug');
  });

  it('falls through empty Title-Case ID/Name/Price/Image URL to lowercase columns', async () => {
    const filePath = path.join(tmpDir, 'dual-header-empty-primary.xlsx');
    writeDualHeaderRow(filePath, {
      id: 'prod_live',
      name: 'Mug',
      price: 12,
      imageUrl: 'https://example.com/mug.png',
    });

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.id, 'prod_live');
    assert.equal(products[0]?.name, 'Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 12);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.image_url, 'https://example.com/mug.png');
  });

  it('reads a snake_case image_url header (Name/Price Title-Case)', async () => {
    const filePath = path.join(tmpDir, 'snake-image-url.xlsx');
    writeCatalog(
      [{ Name: 'Mug', Price: 12, image_url: 'https://example.com/mug.png' }],
      filePath
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.image_url, 'https://example.com/mug.png');
    assert.notEqual(products[0]?.image_url, '');
    assert.equal(products[0]?.name, 'Mug');
    assert.equal(products[0]?.price, 12);
  });
});

describe('syncProductsToStripe remaining fullwidth-decimal, image, and dual-header isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('syncs a fullwidth-decimal Price as 2900 cents, not 2999 and not NaN', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-fullwidth-decimal-sync-'));
    try {
      const filePath = path.join(dir, 'fullwidth-decimal.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price'],
        [
          { t: 's', v: 'Mug' },
          { t: 's', v: '29．99' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 2900);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 2999);
      assert.equal(Number.isNaN(mockStripe.createdPrices[0]?.unit_amount), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards a boolean Image URL true to Stripe as images [true]', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-boolean-image-sync-'));
    try {
      const filePath = path.join(dir, 'boolean-image.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Image URL'],
        [
          { t: 's', v: 'Mug' },
          { t: 'n', v: 12 },
          { t: 'b', v: true },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.createdProducts[0]?.images, [true]);
      assert.notEqual(mockStripe.createdProducts[0]?.images, undefined);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits images when Excel Image URL is numeric 0, instead of sending [0]', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-zero-image-sync-'));
    try {
      const filePath = path.join(dir, 'zero-image.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Image URL'],
        [
          { t: 's', v: 'Mug' },
          { t: 'n', v: 12 },
          { t: 'n', v: 0 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts[0]?.images, undefined);
      assert.notDeepEqual(mockStripe.createdProducts[0]?.images, [0]);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates prod_live when empty ID falls through to lowercase id, and does not create a duplicate', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-dual-id-sync-'));
    try {
      const filePath = path.join(dir, 'dual-id.xlsx');
      writeDualHeaderRow(filePath, {
        id: 'prod_live',
        name: 'Mug',
        price: 12,
      });
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      mockStripe.retrieveById.prod_live = { id: 'prod_live', name: 'Old Mug' };

      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.retrieveCalls, ['prod_live']);
      assert.equal(result.updated.length, 1);
      assert.equal(result.created.length, 0);
      assert.equal(mockStripe.updatedProducts[0]?.name, 'Mug');
      assert.equal(mockStripe.createdProducts.length, 0);
      assert.equal(mockStripe.createdPrices.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uploads a snake_case image_url header value to Stripe images', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-snake-image-sync-'));
    try {
      const filePath = path.join(dir, 'snake-image.xlsx');
      writeCatalog(
        [{ Name: 'Mug', Price: 12, image_url: 'https://example.com/mug.png' }],
        filePath
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.deepEqual(mockStripe.createdProducts[0]?.images, [
        'https://example.com/mug.png',
      ]);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
