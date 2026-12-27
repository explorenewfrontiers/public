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
  const createdSubscriptions: Array<Record<string, unknown>> = [];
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
    subscriptions: {
      create: async (data: Record<string, unknown>) => {
        createdSubscriptions.push(data);
        return { id: `sub_${createdSubscriptions.length}`, ...data };
      },
    },
  };

  return {
    stripe: stripe as unknown as Stripe,
    createdProducts,
    createdPrices,
    updatedProducts,
    createdSubscriptions,
    retrieveById,
    retrieveCalls,
  };
}

describe('parseProductCatalog remaining nickname/trial/pwyw isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-nickname-trial-pwyw-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores Nickname / Price Nickname / Price Name and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'nickname.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Nickname', 'Price Nickname', 'Price Name'],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'Monthly Plan' },
        { t: 's', v: 'Mug - retail' },
        { t: 's', v: 'Mug invoice line' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'Monthly Plan');
    assert.notEqual(products[0]?.name, 'Mug - retail');
    assert.notEqual(products[0]?.sku, 'Mug invoice line');
    assert.equal('nickname' in (products[0] ?? {}), false);
    assert.equal('price_nickname' in (products[0] ?? {}), false);
    assert.equal('price_name' in (products[0] ?? {}), false);
    assert.equal('nickname' in (products[0]?.metadata ?? {}), false);
    assert.equal('price_nickname' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores Trial Period / trial_period_days / Trial Days and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'trial.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Trial Period', 'trial_period_days', 'Trial Days'],
      [
        { t: 's', v: 'Pro Plan' },
        { t: 'n', v: 10 },
        { t: 'n', v: 14 },
        { t: 'n', v: 14 },
        { t: 'n', v: 30 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Pro Plan');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.price, 14);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.sku, '14');
    assert.equal('trial_period' in (products[0] ?? {}), false);
    assert.equal('trial_period_days' in (products[0] ?? {}), false);
    assert.equal('trial_days' in (products[0] ?? {}), false);
    assert.equal('recurring' in (products[0] ?? {}), false);
    assert.equal('trial_period_days' in (products[0]?.metadata ?? {}), false);
    assert.equal('trial_period' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores Min Price / Max Price / custom_unit_amount / Preset Amount and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'pwyw.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Min Price', 'Max Price', 'custom_unit_amount', 'Preset Amount'],
      [
        { t: 's', v: 'Donation' },
        { t: 'n', v: 10 },
        { t: 'n', v: 5 },
        { t: 'n', v: 100 },
        { t: 'b', v: true },
        { t: 'n', v: 10 },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Donation');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.price, 5);
    assert.notEqual(products[0]?.price, 100);
    assert.notEqual(products[0]?.name, 'true');
    assert.equal('min_price' in (products[0] ?? {}), false);
    assert.equal('max_price' in (products[0] ?? {}), false);
    assert.equal('custom_unit_amount' in (products[0] ?? {}), false);
    assert.equal('preset_amount' in (products[0] ?? {}), false);
    assert.equal('custom_unit_amount' in (products[0]?.metadata ?? {}), false);
    assert.equal('min_price' in (products[0]?.metadata ?? {}), false);
  });
});

describe('syncProductsToStripe remaining nickname/trial/pwyw isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('omits nickname so the minted price is not labeled with the Excel Price Nickname', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-nickname-sync-'));
    try {
      const filePath = path.join(dir, 'nickname.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Nickname', 'Price Nickname', 'Price Name'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'Monthly Plan' },
          { t: 's', v: 'Mug - retail' },
          { t: 's', v: 'Mug invoice line' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('nickname' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdPrices[0] as { nickname?: string })?.nickname,
        'Monthly Plan'
      );
      assert.notEqual(
        (mockStripe.createdPrices[0] as { nickname?: string })?.nickname,
        'Mug - retail'
      );
      assert.notEqual(mockStripe.createdProducts[0]?.name, 'Monthly Plan');
      assert.equal('nickname' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('statement_descriptor' in (mockStripe.createdProducts[0] ?? {}), false);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('nickname' in (metadata ?? {}), false);
      assert.equal('price_nickname' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mints a one-time 1000-cent price with no trial_period_days and never creates a subscription', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-trial-sync-'));
    try {
      const filePath = path.join(dir, 'trial.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Trial Period', 'trial_period_days', 'Trial Days'],
        [
          { t: 's', v: 'Pro Plan' },
          { t: 'n', v: 10 },
          { t: 'n', v: 14 },
          { t: 'n', v: 14 },
          { t: 'n', v: 30 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Pro Plan');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 0);
      assert.equal('recurring' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('trial_period_days' in (mockStripe.createdPrices[0] ?? {}), false);
      const recurring = mockStripe.createdPrices[0]?.recurring as
        | { trial_period_days?: number; interval?: string }
        | undefined;
      assert.notEqual(recurring?.trial_period_days, 14);
      assert.notEqual(recurring?.trial_period_days, 30);
      assert.equal(recurring, undefined);
      assert.equal(mockStripe.createdSubscriptions.length, 0);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('trial_period_days' in (metadata ?? {}), false);
      assert.equal('trial_period' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits custom_unit_amount so the minted price is a fixed 1000 cents not a pay-what-you-want slider', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-pwyw-sync-'));
    try {
      const filePath = path.join(dir, 'pwyw.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Min Price', 'Max Price', 'custom_unit_amount', 'Preset Amount'],
        [
          { t: 's', v: 'Donation' },
          { t: 'n', v: 10 },
          { t: 'n', v: 5 },
          { t: 'n', v: 100 },
          { t: 'b', v: true },
          { t: 'n', v: 10 },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Donation');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 500);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 10000);
      assert.equal('custom_unit_amount' in (mockStripe.createdPrices[0] ?? {}), false);
      const custom = mockStripe.createdPrices[0]?.custom_unit_amount as
        | { enabled?: boolean; minimum?: number; maximum?: number; preset?: number }
        | undefined;
      assert.notEqual(custom?.enabled, true);
      assert.notEqual(custom?.minimum, 500);
      assert.notEqual(custom?.maximum, 10000);
      assert.notEqual(custom?.preset, 1000);
      assert.equal(custom, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('custom_unit_amount' in (metadata ?? {}), false);
      assert.equal('min_price' in (metadata ?? {}), false);
      assert.equal('max_price' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits nickname, trial_period_days, and custom_unit_amount', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-nickname-trial-pwyw-update-'));
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'Nickname',
          'Trial Period',
          'trial_period_days',
          'Min Price',
          'Max Price',
          'custom_unit_amount',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Pro Plan' },
          { t: 'n', v: 10 },
          { t: 's', v: 'Monthly Plan' },
          { t: 'n', v: 14 },
          { t: 'n', v: 14 },
          { t: 'n', v: 5 },
          { t: 'n', v: 100 },
          { t: 'b', v: true },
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
      assert.equal('nickname' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('trial_period_days' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('custom_unit_amount' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('recurring' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdSubscriptions.length, 0);
      assert.equal(mockStripe.createdPrices.length, 0);
      assert.equal(mockStripe.createdProducts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
