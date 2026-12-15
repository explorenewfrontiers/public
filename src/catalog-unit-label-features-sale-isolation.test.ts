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

describe('parseProductCatalog remaining unit-label/features/sale-window isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-unit-feat-sale-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores Unit Label / unit_label / Billing Unit and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'unit-label.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Unit Label', 'unit_label', 'Billing Unit'],
      [
        { t: 's', v: 'Seat License' },
        { t: 'n', v: 10 },
        { t: 's', v: 'seat' },
        { t: 's', v: 'seat' },
        { t: 's', v: 'license' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Seat License');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'seat');
    assert.notEqual(products[0]?.name, 'license');
    assert.equal('unit_label' in (products[0] ?? {}), false);
    assert.equal('billing_unit' in (products[0] ?? {}), false);
    assert.equal('unit_label' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores Features / Marketing Features / Highlights', async () => {
    const filePath = path.join(tmpDir, 'marketing-features.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Features', 'Marketing Features', 'Highlights'],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'Dishwasher safe' },
        { t: 's', v: 'Microwave safe' },
        { t: 's', v: 'Lead-free glaze' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'Dishwasher safe');
    assert.notEqual(products[0]?.description, 'Dishwasher safe');
    assert.notEqual(products[0]?.description, 'Microwave safe');
    assert.equal('marketing_features' in (products[0] ?? {}), false);
    assert.equal('features' in (products[0] ?? {}), false);
    assert.equal('highlights' in (products[0] ?? {}), false);
    assert.equal('marketing_features' in (products[0]?.metadata ?? {}), false);
    assert.equal('features' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores special_price / special_from_date / Date sale price starts and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'special-price.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'special_price',
        'special_from_date',
        'special_to_date',
        'Date sale price starts',
        'Date sale price ends',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 'n', v: 7.99 },
        { t: 's', v: '2026-12-01' },
        { t: 's', v: '2026-12-31' },
        { t: 's', v: '2026-12-01' },
        { t: 's', v: '2026-12-31' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.price, 7.99);
    assert.equal('special_price' in (products[0] ?? {}), false);
    assert.equal('special_from_date' in (products[0] ?? {}), false);
    assert.equal('special_to_date' in (products[0] ?? {}), false);
    assert.equal('date_sale_price_starts' in (products[0] ?? {}), false);
    assert.equal('sale_price' in (products[0] ?? {}), false);
  });
});

describe('syncProductsToStripe remaining unit-label/features/sale-window isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('omits unit_label so invoices do not show the Excel seat / license unit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-unit-sync-'));
    try {
      const filePath = path.join(dir, 'unit-label.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Unit Label', 'Billing Unit'],
        [
          { t: 's', v: 'Seat License' },
          { t: 'n', v: 10 },
          { t: 's', v: 'seat' },
          { t: 's', v: 'license' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Seat License');
      assert.equal('unit_label' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdProducts[0] as { unit_label?: string })?.unit_label,
        'seat'
      );
      assert.notEqual(
        (mockStripe.createdProducts[0] as { unit_label?: string })?.unit_label,
        'license'
      );
      const metadata = mockStripe.createdProducts[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('unit_label' in (metadata ?? {}), false);
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('unit_label' in (mockStripe.createdPrices[0] ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits marketing_features so Pricing Table bullets never get the Excel Highlights', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-feat-sync-'));
    try {
      const filePath = path.join(dir, 'marketing-features.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Features', 'Marketing Features', 'Highlights'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'Dishwasher safe' },
          { t: 's', v: 'Microwave safe' },
          { t: 's', v: 'Lead-free glaze' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal('marketing_features' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('features' in (mockStripe.createdProducts[0] ?? {}), false);
      const marketingFeatures = (
        mockStripe.createdProducts[0] as {
          marketing_features?: Array<{ name: string }>;
        }
      )?.marketing_features;
      assert.equal(marketingFeatures, undefined);
      const metadata = mockStripe.createdProducts[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('features' in (metadata ?? {}), false);
      assert.equal('highlights' in (metadata ?? {}), false);
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mints a 1000-cent list price with no sale price or schedule for Magento special_price 7.99', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-sale-sync-'));
    try {
      const filePath = path.join(dir, 'special-price.xlsx');
      writeTypedRow(
        filePath,
        [
          'Name',
          'Price',
          'special_price',
          'special_from_date',
          'special_to_date',
          'Date sale price starts',
        ],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 'n', v: 7.99 },
          { t: 's', v: '2026-12-01' },
          { t: 's', v: '2026-12-31' },
          { t: 's', v: '2026-12-01' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 799);
      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal('special_price' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('active_from' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('redeem_by' in (mockStripe.createdPrices[0] ?? {}), false);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('special_price' in (metadata ?? {}), false);
      assert.equal('special_from_date' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits unit_label, marketing_features, and mints no sale price', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-unit-feat-update-'));
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'Unit Label',
          'Features',
          'special_price',
          'special_from_date',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Seat License' },
          { t: 'n', v: 10 },
          { t: 's', v: 'seat' },
          { t: 's', v: 'SSO included' },
          { t: 'n', v: 7.99 },
          { t: 's', v: '2026-12-01' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      mockStripe.retrieveById.prod_live = {
        id: 'prod_live',
        name: 'Live License',
      };

      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(result.updated.length, 1);
      assert.equal(result.created.length, 0);
      assert.equal(mockStripe.updatedProducts[0]?.name, 'Seat License');
      assert.equal('unit_label' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('marketing_features' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.updatedProducts[0] as { unit_label?: string })?.unit_label,
        'seat'
      );
      assert.equal(mockStripe.createdPrices.length, 0);
      assert.equal(mockStripe.createdProducts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
