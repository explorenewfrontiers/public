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
  const createdCheckoutSessions: Array<Record<string, unknown>> = [];
  const createdCustomers: Array<Record<string, unknown>> = [];
  const createdPaymentIntents: Array<Record<string, unknown>> = [];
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
    customers: {
      create: async (data: Record<string, unknown>) => {
        const customer = { id: `cus_${createdCustomers.length + 1}`, ...data };
        createdCustomers.push(customer);
        return customer;
      },
    },
    paymentIntents: {
      create: async (data: Record<string, unknown>) => {
        const intent = { id: `pi_${createdPaymentIntents.length + 1}`, ...data };
        createdPaymentIntents.push(intent);
        return intent;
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
    createdCheckoutSessions,
    createdCustomers,
    createdPaymentIntents,
    retrieveById,
    retrieveCalls,
  };
}

describe('parseProductCatalog remaining payment-method/locale/adaptive isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'stripe-catalog-payment-method-locale-adaptive-')
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores payment_method_types / wallets / link and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'payment-methods.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'payment_method_types',
        'wallets',
        'link',
        'Payment Method Types',
        'Wallets',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'card,link,klarna' },
        { t: 's', v: 'apple_pay,google_pay' },
        { t: 'b', v: true },
        { t: 's', v: 'card,link' },
        { t: 's', v: 'apple_pay' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'card,link,klarna');
    assert.notEqual(products[0]?.name, 'apple_pay,google_pay');
    assert.notEqual(products[0]?.sku, 'link');
    assert.equal('payment_method_types' in (products[0] ?? {}), false);
    assert.equal('wallets' in (products[0] ?? {}), false);
    assert.equal('link' in (products[0] ?? {}), false);
    assert.equal('payment_method_options' in (products[0] ?? {}), false);
    assert.equal('capture_method' in (products[0] ?? {}), false);
    assert.equal('payment_method_types' in (products[0]?.metadata ?? {}), false);
    assert.equal('wallets' in (products[0]?.metadata ?? {}), false);
    assert.equal('link' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores locale / custom_text / submit_type and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'checkout-locale.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'locale',
        'custom_text',
        'submit_type',
        'Locale',
        'Submit Type',
        'Custom Text',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'ja' },
        { t: 's', v: '{"submit":{"message":"募金する"}}' },
        { t: 's', v: 'donate' },
        { t: 's', v: 'ja' },
        { t: 's', v: 'donate' },
        { t: 's', v: '{"submit":{"message":"募金する"}}' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'ja');
    assert.notEqual(products[0]?.name, 'donate');
    assert.notEqual(products[0]?.name, '募金する');
    assert.equal('locale' in (products[0] ?? {}), false);
    assert.equal('custom_text' in (products[0] ?? {}), false);
    assert.equal('submit_type' in (products[0] ?? {}), false);
    assert.equal('consent_collection' in (products[0] ?? {}), false);
    assert.equal('locale' in (products[0]?.metadata ?? {}), false);
    assert.equal('custom_text' in (products[0]?.metadata ?? {}), false);
    assert.equal('submit_type' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores adaptive_pricing / saved_payment_method_options / payment_method_collection and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'adaptive-pricing.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'adaptive_pricing',
        'saved_payment_method_options',
        'payment_method_collection',
        'Adaptive Pricing',
        'Payment Method Collection',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 'b', v: true },
        { t: 's', v: '{"payment_method_save":"enabled"}' },
        { t: 's', v: 'always' },
        { t: 'b', v: true },
        { t: 's', v: 'always' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'always');
    assert.notEqual(products[0]?.name, 'true');
    assert.equal('adaptive_pricing' in (products[0] ?? {}), false);
    assert.equal('saved_payment_method_options' in (products[0] ?? {}), false);
    assert.equal('payment_method_collection' in (products[0] ?? {}), false);
    assert.equal('customer_creation' in (products[0] ?? {}), false);
    assert.equal('adaptive_pricing' in (products[0]?.metadata ?? {}), false);
    assert.equal('saved_payment_method_options' in (products[0]?.metadata ?? {}), false);
    assert.equal('payment_method_collection' in (products[0]?.metadata ?? {}), false);
  });
});

describe('syncProductsToStripe remaining payment-method/locale/adaptive isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('omits payment_method_types / wallets / link so Checkout never offers Link, Klarna, or wallets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-payment-methods-sync-'));
    try {
      const filePath = path.join(dir, 'payment-methods.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'payment_method_types', 'wallets', 'link'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'card,link,klarna' },
          { t: 's', v: 'apple_pay,google_pay' },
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
      assert.equal('payment_method_types' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('wallets' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('link' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('payment_method_options' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('capture_method' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('payment_intent_data' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('payment_method_types' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      assert.equal(mockStripe.createdPaymentIntents.length, 0);
      const paymentMethodTypes = mockStripe.createdPrices[0]?.payment_method_types as
        | string[]
        | undefined;
      assert.equal(Array.isArray(paymentMethodTypes) && paymentMethodTypes.includes('link'), false);
      assert.equal(
        Array.isArray(paymentMethodTypes) && paymentMethodTypes.includes('klarna'),
        false
      );
      assert.equal(paymentMethodTypes, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('payment_method_types' in (metadata ?? {}), false);
      assert.equal('wallets' in (metadata ?? {}), false);
      assert.equal('link' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits locale / custom_text / submit_type so Checkout never localizes copy or donate submit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-locale-sync-'));
    try {
      const filePath = path.join(dir, 'checkout-locale.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'locale', 'custom_text', 'submit_type'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'ja' },
          { t: 's', v: '{"submit":{"message":"募金する"}}' },
          { t: 's', v: 'donate' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('locale' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('custom_text' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('submit_type' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('consent_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('terms_of_service' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('locale' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const customText = mockStripe.createdPrices[0]?.custom_text as
        | { submit?: { message?: string } }
        | undefined;
      assert.notEqual(customText?.submit?.message, '募金する');
      assert.equal(customText, undefined);
      assert.notEqual(mockStripe.createdPrices[0]?.submit_type, 'donate');
      assert.notEqual(mockStripe.createdPrices[0]?.locale, 'ja');
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('locale' in (metadata ?? {}), false);
      assert.equal('custom_text' in (metadata ?? {}), false);
      assert.equal('submit_type' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits adaptive_pricing / saved PM options so Checkout never localizes currency or saves cards', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-adaptive-sync-'));
    try {
      const filePath = path.join(dir, 'adaptive-pricing.xlsx');
      writeTypedRow(
        filePath,
        [
          'Name',
          'Price',
          'adaptive_pricing',
          'saved_payment_method_options',
          'payment_method_collection',
        ],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 'b', v: true },
          { t: 's', v: '{"payment_method_save":"enabled"}' },
          { t: 's', v: 'always' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('adaptive_pricing' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('saved_payment_method_options' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('payment_method_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('customer_creation' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('invoice_creation' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdCustomers.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const adaptive = mockStripe.createdPrices[0]?.adaptive_pricing as
        | { enabled?: boolean }
        | undefined;
      assert.notEqual(adaptive?.enabled, true);
      assert.equal(adaptive, undefined);
      assert.notEqual(mockStripe.createdPrices[0]?.payment_method_collection, 'always');
      const savedOptions = mockStripe.createdPrices[0]?.saved_payment_method_options as
        | { payment_method_save?: string }
        | undefined;
      assert.notEqual(savedOptions?.payment_method_save, 'enabled');
      assert.equal(savedOptions, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('adaptive_pricing' in (metadata ?? {}), false);
      assert.equal('saved_payment_method_options' in (metadata ?? {}), false);
      assert.equal('payment_method_collection' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits payment_method_types, locale, and adaptive_pricing', async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'catalog-payment-method-locale-adaptive-update-')
    );
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'payment_method_types',
          'wallets',
          'link',
          'locale',
          'custom_text',
          'submit_type',
          'adaptive_pricing',
          'saved_payment_method_options',
          'payment_method_collection',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'card,link,klarna' },
          { t: 's', v: 'apple_pay,google_pay' },
          { t: 'b', v: true },
          { t: 's', v: 'ja' },
          { t: 's', v: '{"submit":{"message":"募金する"}}' },
          { t: 's', v: 'donate' },
          { t: 'b', v: true },
          { t: 's', v: '{"payment_method_save":"enabled"}' },
          { t: 's', v: 'always' },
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
      assert.equal('payment_method_types' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('wallets' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('link' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('locale' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('custom_text' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('submit_type' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('adaptive_pricing' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(
        'saved_payment_method_options' in (mockStripe.updatedProducts[0] ?? {}),
        false
      );
      assert.equal('payment_method_collection' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdCustomers.length, 0);
      assert.equal(mockStripe.createdPaymentIntents.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      assert.equal(mockStripe.createdPrices.length, 0);
      assert.equal(mockStripe.createdProducts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
