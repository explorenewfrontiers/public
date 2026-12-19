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
  const createdFeatures: Array<Record<string, unknown>> = [];
  const attachedFeatures: Array<Record<string, unknown>> = [];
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
      createFeature: async (data: Record<string, unknown>) => {
        attachedFeatures.push(data);
        return { id: `prodfeat_${attachedFeatures.length}`, ...data };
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
    entitlements: {
      features: {
        create: async (data: Record<string, unknown>) => {
          createdFeatures.push(data);
          return { id: `feat_${createdFeatures.length}`, ...data };
        },
      },
    },
  };

  return {
    stripe: stripe as unknown as Stripe,
    createdProducts,
    createdPrices,
    updatedProducts,
    createdFeatures,
    attachedFeatures,
    retrieveById,
    retrieveCalls,
  };
}

describe('parseProductCatalog remaining setup-fee/entitlement/platform-fee isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-setup-ent-fee-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores Setup Fee / setup_fee / Setup Cost and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'setup-fee.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Setup Fee', 'setup_fee', 'Setup Cost'],
      [
        { t: 's', v: 'Pro Plan' },
        { t: 'n', v: 10 },
        { t: 'n', v: 50 },
        { t: 'n', v: 50 },
        { t: 'n', v: 75 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Pro Plan');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.price, 50);
    assert.notEqual(products[0]?.price, 75);
    assert.equal('setup_fee' in (products[0] ?? {}), false);
    assert.equal('setup_cost' in (products[0] ?? {}), false);
    assert.equal('setup_fee' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores Entitlement / Feature ID / entitlement_feature', async () => {
    const filePath = path.join(tmpDir, 'entitlement.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Entitlement', 'Feature ID', 'entitlement_feature'],
      [
        { t: 's', v: 'Pro Plan' },
        { t: 'n', v: 10 },
        { t: 's', v: 'sso' },
        { t: 's', v: 'feat_sso' },
        { t: 's', v: 'feat_api_access' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Pro Plan');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'sso');
    assert.notEqual(products[0]?.sku, 'feat_sso');
    assert.equal('entitlement' in (products[0] ?? {}), false);
    assert.equal('feature_id' in (products[0] ?? {}), false);
    assert.equal('entitlement_feature' in (products[0] ?? {}), false);
    assert.equal('entitlement' in (products[0]?.metadata ?? {}), false);
    assert.equal('feature_id' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores Application Fee Percent / application_fee_percent / Platform Fee and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'platform-fee.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Application Fee Percent', 'application_fee_percent', 'Platform Fee'],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 'n', v: 10 },
        { t: 'n', v: 15 },
        { t: 'n', v: 2 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.price, 2);
    assert.equal('application_fee_percent' in (products[0] ?? {}), false);
    assert.equal('platform_fee' in (products[0] ?? {}), false);
    assert.equal('transfer_data' in (products[0] ?? {}), false);
    assert.equal('application_fee_percent' in (products[0]?.metadata ?? {}), false);
    assert.equal('platform_fee' in (products[0]?.metadata ?? {}), false);
  });
});

describe('syncProductsToStripe remaining setup-fee/entitlement/platform-fee isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('mints only the 1000-cent list price with no companion setup-fee price', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-setup-sync-'));
    try {
      const filePath = path.join(dir, 'setup-fee.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Setup Fee', 'Setup Cost'],
        [
          { t: 's', v: 'Pro Plan' },
          { t: 'n', v: 10 },
          { t: 'n', v: 50 },
          { t: 'n', v: 75 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Pro Plan');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 5000);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 7500);
      const amounts = mockStripe.createdPrices.map((price) => price.unit_amount);
      assert.equal(amounts.includes(5000), false);
      assert.equal(amounts.includes(7500), false);
      assert.equal('setup_fee' in (mockStripe.createdPrices[0] ?? {}), false);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('setup_fee' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never calls entitlements.features.create or products.createFeature for Excel Feature ID', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-ent-sync-'));
    try {
      const filePath = path.join(dir, 'entitlement.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Entitlement', 'Feature ID', 'entitlement_feature'],
        [
          { t: 's', v: 'Pro Plan' },
          { t: 'n', v: 10 },
          { t: 's', v: 'sso' },
          { t: 's', v: 'feat_sso' },
          { t: 's', v: 'feat_api_access' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Pro Plan');
      assert.equal(mockStripe.createdFeatures.length, 0);
      assert.equal(mockStripe.attachedFeatures.length, 0);
      assert.equal('features' in (mockStripe.createdProducts[0] ?? {}), false);
      const metadata = mockStripe.createdProducts[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('entitlement' in (metadata ?? {}), false);
      assert.equal('feature_id' in (metadata ?? {}), false);
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits application_fee_percent and transfer_data so the minted price has no platform cut', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-fee-sync-'));
    try {
      const filePath = path.join(dir, 'platform-fee.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Application Fee Percent', 'Platform Fee'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 'n', v: 10 },
          { t: 'n', v: 2 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 200);
      assert.equal('application_fee_percent' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('application_fee_amount' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('transfer_data' in (mockStripe.createdPrices[0] ?? {}), false);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('application_fee_percent' in (metadata ?? {}), false);
      assert.equal('platform_fee' in (metadata ?? {}), false);
      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits entitlements, mints no setup-fee price, and attaches no platform fee', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-setup-ent-fee-update-'));
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'Setup Fee',
          'Feature ID',
          'Application Fee Percent',
          'Platform Fee',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Pro Plan' },
          { t: 'n', v: 10 },
          { t: 'n', v: 50 },
          { t: 's', v: 'feat_sso' },
          { t: 'n', v: 10 },
          { t: 'n', v: 2 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      mockStripe.retrieveById.prod_live = {
        id: 'prod_live',
        name: 'Live Plan',
      };

      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(result.updated.length, 1);
      assert.equal(result.created.length, 0);
      assert.equal(mockStripe.updatedProducts[0]?.name, 'Pro Plan');
      assert.equal('setup_fee' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('application_fee_percent' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('transfer_data' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdFeatures.length, 0);
      assert.equal(mockStripe.attachedFeatures.length, 0);
      assert.equal(mockStripe.createdPrices.length, 0);
      assert.equal(mockStripe.createdProducts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
