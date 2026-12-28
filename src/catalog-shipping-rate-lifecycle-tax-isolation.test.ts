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
  const updatedSubscriptions: Array<Record<string, unknown>> = [];
  const createdShippingRates: Array<Record<string, unknown>> = [];
  const createdCheckoutSessions: Array<Record<string, unknown>> = [];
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
      update: async (id: string, data: Record<string, unknown>) => {
        const updated = { id, ...data };
        updatedSubscriptions.push(updated);
        return updated;
      },
    },
    shippingRates: {
      create: async (data: Record<string, unknown>) => {
        const rate = { id: `shr_${createdShippingRates.length + 1}`, ...data };
        createdShippingRates.push(rate);
        return rate;
      },
    },
    checkout: {
      sessions: {
        create: async (data: Record<string, unknown>) => {
          const session = { id: `cs_${createdCheckoutSessions.length + 1}`, ...data };
          createdCheckoutSessions.push(session);
          return session;
        },
      },
    },
  };

  return {
    stripe: stripe as unknown as Stripe,
    createdProducts,
    createdPrices,
    updatedProducts,
    createdSubscriptions,
    updatedSubscriptions,
    createdShippingRates,
    createdCheckoutSessions,
    retrieveById,
    retrieveCalls,
  };
}

describe('parseProductCatalog remaining shipping-rate/lifecycle/tax isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-shipping-lifecycle-tax-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores Shipping Rate / shipping_rates / shipping_options and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'shipping-rate.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Shipping Rate', 'shipping_rates', 'shipping_options'],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 'n', v: 5.99 },
        { t: 's', v: 'shr_standard' },
        { t: 's', v: 'Standard' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.price, 5.99);
    assert.notEqual(products[0]?.name, 'Standard');
    assert.notEqual(products[0]?.sku, 'shr_standard');
    assert.equal('shipping_rate' in (products[0] ?? {}), false);
    assert.equal('shipping_rates' in (products[0] ?? {}), false);
    assert.equal('shipping_options' in (products[0] ?? {}), false);
    assert.equal('shipping_rate' in (products[0]?.metadata ?? {}), false);
    assert.equal('shipping_options' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores Billing Cycle Anchor / cancel_at / Cancel At Period End and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'lifecycle.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Billing Cycle Anchor', 'cancel_at', 'Cancel At Period End'],
      [
        { t: 's', v: 'Pro Plan' },
        { t: 'n', v: 10 },
        { t: 'n', v: 1735689600 },
        { t: 'n', v: 1767225600 },
        { t: 'b', v: true },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Pro Plan');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.price, 1735689600);
    assert.notEqual(products[0]?.price, 1767225600);
    assert.notEqual(products[0]?.name, 'true');
    assert.equal('billing_cycle_anchor' in (products[0] ?? {}), false);
    assert.equal('cancel_at' in (products[0] ?? {}), false);
    assert.equal('cancel_at_period_end' in (products[0] ?? {}), false);
    assert.equal('recurring' in (products[0] ?? {}), false);
    assert.equal('billing_cycle_anchor' in (products[0]?.metadata ?? {}), false);
    assert.equal('cancel_at' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores automatic_tax / tax_id_collection / Tax ID Collection and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'automatic-tax.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'automatic_tax', 'Automatic Tax', 'tax_id_collection', 'Tax ID Collection'],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 'b', v: true },
        { t: 'b', v: true },
        { t: 'b', v: true },
        { t: 'b', v: true },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'true');
    assert.equal('automatic_tax' in (products[0] ?? {}), false);
    assert.equal('tax_id_collection' in (products[0] ?? {}), false);
    assert.equal('tax_id' in (products[0] ?? {}), false);
    assert.equal('automatic_tax' in (products[0]?.metadata ?? {}), false);
    assert.equal('tax_id_collection' in (products[0]?.metadata ?? {}), false);
  });
});

describe('syncProductsToStripe remaining shipping-rate/lifecycle/tax isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('omits shipping_options so Checkout never gets a $5.99 rate and never creates a Shipping Rate', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-shipping-rate-sync-'));
    try {
      const filePath = path.join(dir, 'shipping-rate.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Shipping Rate', 'shipping_rates', 'shipping_options'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 'n', v: 5.99 },
          { t: 's', v: 'shr_standard' },
          { t: 's', v: 'Standard' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 599);
      assert.equal('shipping_options' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('shipping_rate' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('shipping_rates' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('shippable' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdShippingRates.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('shipping_rate' in (metadata ?? {}), false);
      assert.equal('shipping_options' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mints a one-time 1000-cent price with no cancel_at / billing_cycle_anchor and never updates a subscription', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-lifecycle-sync-'));
    try {
      const filePath = path.join(dir, 'lifecycle.xlsx');
      writeTypedRow(
        filePath,
        [
          'Name',
          'Price',
          'Billing Cycle Anchor',
          'billing_cycle_anchor',
          'cancel_at',
          'Cancel At Period End',
        ],
        [
          { t: 's', v: 'Pro Plan' },
          { t: 'n', v: 10 },
          { t: 'n', v: 1735689600 },
          { t: 'n', v: 1735689600 },
          { t: 'n', v: 1767225600 },
          { t: 'b', v: true },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Pro Plan');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 1735689600);
      assert.equal('recurring' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('cancel_at' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('cancel_at_period_end' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('billing_cycle_anchor' in (mockStripe.createdPrices[0] ?? {}), false);
      const recurring = mockStripe.createdPrices[0]?.recurring as
        | { billing_cycle_anchor?: number; interval?: string }
        | undefined;
      assert.notEqual(recurring?.billing_cycle_anchor, 1735689600);
      assert.equal(recurring, undefined);
      assert.equal(mockStripe.createdSubscriptions.length, 0);
      assert.equal(mockStripe.updatedSubscriptions.length, 0);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('cancel_at' in (metadata ?? {}), false);
      assert.equal('billing_cycle_anchor' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits automatic_tax and tax_id_collection so Checkout never enables Stripe Tax or VAT collection', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-automatic-tax-sync-'));
    try {
      const filePath = path.join(dir, 'automatic-tax.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'automatic_tax', 'Automatic Tax', 'tax_id_collection', 'Tax ID Collection'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 'b', v: true },
          { t: 'b', v: true },
          { t: 'b', v: true },
          { t: 'b', v: true },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('automatic_tax' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('tax_id_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('automatic_tax' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('tax_id_collection' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('tax_code' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('tax_rates' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const tax = mockStripe.createdPrices[0]?.automatic_tax as
        | { enabled?: boolean }
        | undefined;
      assert.notEqual(tax?.enabled, true);
      assert.equal(tax, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('automatic_tax' in (metadata ?? {}), false);
      assert.equal('tax_id_collection' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits shipping_options, cancel_at, and automatic_tax', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-shipping-lifecycle-tax-update-'));
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'Shipping Rate',
          'shipping_options',
          'Billing Cycle Anchor',
          'cancel_at',
          'Cancel At Period End',
          'automatic_tax',
          'tax_id_collection',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Pro Plan' },
          { t: 'n', v: 10 },
          { t: 'n', v: 5.99 },
          { t: 's', v: 'Standard' },
          { t: 'n', v: 1735689600 },
          { t: 'n', v: 1767225600 },
          { t: 'b', v: true },
          { t: 'b', v: true },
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
      assert.equal('shipping_options' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('shipping_rate' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('cancel_at' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('cancel_at_period_end' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('billing_cycle_anchor' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('automatic_tax' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('tax_id_collection' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdShippingRates.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      assert.equal(mockStripe.createdSubscriptions.length, 0);
      assert.equal(mockStripe.updatedSubscriptions.length, 0);
      assert.equal(mockStripe.createdPrices.length, 0);
      assert.equal(mockStripe.createdProducts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
