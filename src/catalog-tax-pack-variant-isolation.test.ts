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

describe('parseProductCatalog remaining tax/pack/variant isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-tax-pack-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores Tax Code / tax_code / Tax class / Taxable / Tax Behavior and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'tax.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Tax Code', 'tax_code', 'Tax class', 'Taxable', 'Tax Behavior'],
      [
        { t: 's', v: 'Taxed Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'txcd_99999999' },
        { t: 's', v: 'txcd_00000000' },
        { t: 's', v: 'reduced-rate' },
        { t: 'b', v: false },
        { t: 's', v: 'inclusive' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Taxed Mug');
    assert.equal(products[0]?.price, 10);
    assert.equal('tax_code' in (products[0] ?? {}), false);
    assert.equal('taxable' in (products[0] ?? {}), false);
    assert.equal('tax_behavior' in (products[0] ?? {}), false);
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.notEqual(products[0]?.price, 0);
  });

  it('ignores Package Quantity / Unit Count and keeps the row price as dollars, not per-unit', async () => {
    const filePath = path.join(tmpDir, 'pack.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Package Quantity', 'Unit Count'],
      [
        { t: 's', v: 'Case of Mugs' },
        { t: 'n', v: 24 },
        { t: 'n', v: 12 },
        { t: 'n', v: 12 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Case of Mugs');
    assert.equal(products[0]?.price, 24);
    assert.notEqual(products[0]?.price, 2);
    assert.equal('package_quantity' in (products[0] ?? {}), false);
    assert.equal('transform_quantity' in (products[0] ?? {}), false);
  });

  it('ignores Handle / Option1 Value so two Shopify variant rows share the parent Name', async () => {
    const filePath = path.join(tmpDir, 'variants.xlsx');
    writeTypedSheet(
      filePath,
      ['Handle', 'Name', 'Option1 Name', 'Option1 Value', 'Price'],
      [
        [
          { t: 's', v: 'mug' },
          { t: 's', v: 'Mug' },
          { t: 's', v: 'Size' },
          { t: 's', v: 'Small' },
          { t: 'n', v: 10 },
        ],
        [
          { t: 's', v: 'mug' },
          { t: 's', v: 'Mug' },
          { t: 's', v: 'Size' },
          { t: 's', v: 'Large' },
          { t: 'n', v: 12 },
        ],
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 2);
    assert.equal(products[0]?.name, 'Mug');
    assert.equal(products[1]?.name, 'Mug');
    assert.notEqual(products[0]?.name, 'Mug - Small');
    assert.notEqual(products[1]?.name, 'Mug - Large');
    assert.equal(products[0]?.id, '');
    assert.equal(products[1]?.id, '');
    assert.notEqual(products[0]?.id, 'mug');
    assert.equal(products[0]?.price, 10);
    assert.equal(products[1]?.price, 12);
    assert.equal('handle' in (products[0] ?? {}), false);
    assert.equal('option1_value' in (products[0] ?? {}), false);
  });
});

describe('syncProductsToStripe remaining tax/pack/variant isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('omits tax_code on create and tax_behavior on the price even when Excel tax columns are set', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-tax-sync-'));
    try {
      const filePath = path.join(dir, 'tax.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Tax Code', 'Taxable', 'Tax Behavior'],
        [
          { t: 's', v: 'Taxed Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'txcd_99999999' },
          { t: 'b', v: false },
          { t: 's', v: 'inclusive' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Taxed Mug');
      assert.equal('tax_code' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdProducts[0] as { tax_code?: string })?.tax_code,
        'txcd_99999999'
      );
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('tax_behavior' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdPrices[0] as { tax_behavior?: string })?.tax_behavior,
        'inclusive'
      );
      assert.equal('tax_code' in (mockStripe.createdPrices[0] ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves an existing product without tax_code when Excel Tax Code is set on an ID-row', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-tax-update-'));
    try {
      const filePath = path.join(dir, 'tax-update.xlsx');
      writeTypedRow(
        filePath,
        ['ID', 'Name', 'Price', 'Tax Code', 'Tax Behavior'],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Taxed Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'txcd_99999999' },
          { t: 's', v: 'inclusive' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      mockStripe.retrieveById.prod_live = {
        id: 'prod_live',
        name: 'Live Mug',
        tax_code: null,
      };

      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(result.updated.length, 1);
      assert.equal(result.created.length, 0);
      assert.equal(mockStripe.updatedProducts[0]?.name, 'Taxed Mug');
      assert.equal('tax_code' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('tax_behavior' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdPrices.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mints a 2400-cent one-time price with no transform_quantity for a 12-pack at $24', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-pack-sync-'));
    try {
      const filePath = path.join(dir, 'pack.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Package Quantity', 'Unit Count'],
        [
          { t: 's', v: 'Case of Mugs' },
          { t: 'n', v: 24 },
          { t: 'n', v: 12 },
          { t: 'n', v: 12 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 2400);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 200);
      assert.equal('transform_quantity' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('billing_scheme' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Case of Mugs');
      assert.equal('shippable' in (mockStripe.createdProducts[0] ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates two products named Mug instead of one product with two variant prices', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-variant-sync-'));
    try {
      const filePath = path.join(dir, 'variants.xlsx');
      writeTypedSheet(
        filePath,
        ['Handle', 'Name', 'Option1 Value', 'Price'],
        [
          [
            { t: 's', v: 'mug' },
            { t: 's', v: 'Mug' },
            { t: 's', v: 'Small' },
            { t: 'n', v: 10 },
          ],
          [
            { t: 's', v: 'mug' },
            { t: 's', v: 'Mug' },
            { t: 's', v: 'Large' },
            { t: 'n', v: 12 },
          ],
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 2);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Mug');
      assert.equal(mockStripe.createdProducts[1]?.name, 'Mug');
      assert.notEqual(mockStripe.createdProducts[0]?.name, 'Mug - Small');
      assert.equal(mockStripe.createdProducts[0]?.id, 'prod_1');
      assert.equal(mockStripe.createdProducts[1]?.id, 'prod_2');
      assert.equal(mockStripe.createdPrices.length, 2);
      assert.equal(mockStripe.createdPrices[0]?.product, 'prod_1');
      assert.equal(mockStripe.createdPrices[1]?.product, 'prod_2');
      assert.notEqual(mockStripe.createdPrices[0]?.product, mockStripe.createdPrices[1]?.product);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal(mockStripe.createdPrices[1]?.unit_amount, 1200);
      assert.equal('nickname' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdPrices[0] as { nickname?: string })?.nickname,
        'Small'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
