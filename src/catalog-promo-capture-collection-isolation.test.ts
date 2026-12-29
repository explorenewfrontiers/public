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
  const createdPromotionCodes: Array<Record<string, unknown>> = [];
  const createdCoupons: Array<Record<string, unknown>> = [];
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
    promotionCodes: {
      create: async (data: Record<string, unknown>) => {
        const code = { id: `promo_${createdPromotionCodes.length + 1}`, ...data };
        createdPromotionCodes.push(code);
        return code;
      },
    },
    coupons: {
      create: async (data: Record<string, unknown>) => {
        const coupon = { id: `coupon_${createdCoupons.length + 1}`, ...data };
        createdCoupons.push(coupon);
        return coupon;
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
    createdPromotionCodes,
    createdCoupons,
    createdPaymentIntents,
    retrieveById,
    retrieveCalls,
  };
}

describe('parseProductCatalog remaining promo/capture/collection isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-promo-capture-collection-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores allow_promotion_codes / Promotion Code / promo_code and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'promo-code.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'allow_promotion_codes', 'Promotion Code', 'promo_code'],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 'b', v: true },
        { t: 's', v: 'SAVE20' },
        { t: 's', v: 'promo_live' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.price, 8);
    assert.notEqual(products[0]?.name, 'SAVE20');
    assert.notEqual(products[0]?.sku, 'promo_live');
    assert.equal('allow_promotion_codes' in (products[0] ?? {}), false);
    assert.equal('promotion_code' in (products[0] ?? {}), false);
    assert.equal('promo_code' in (products[0] ?? {}), false);
    assert.equal('discounts' in (products[0] ?? {}), false);
    assert.equal('allow_promotion_codes' in (products[0]?.metadata ?? {}), false);
    assert.equal('promotion_code' in (products[0]?.metadata ?? {}), false);
    assert.equal('promo_code' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores capture_method / Capture Method / manual capture and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'capture-method.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'capture_method', 'Capture Method', 'manual capture'],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'manual' },
        { t: 's', v: 'manual' },
        { t: 'b', v: true },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'manual');
    assert.equal('capture_method' in (products[0] ?? {}), false);
    assert.equal('payment_intent_data' in (products[0] ?? {}), false);
    assert.equal('manual_capture' in (products[0] ?? {}), false);
    assert.equal('capture_method' in (products[0]?.metadata ?? {}), false);
    assert.equal('manual_capture' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores phone_number_collection / name_collection / billing_address_collection and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'checkout-collection.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'phone_number_collection',
        'name_collection',
        'billing_address_collection',
        'Phone Number Collection',
        'Billing Address Collection',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 'b', v: true },
        { t: 'b', v: true },
        { t: 's', v: 'required' },
        { t: 'b', v: true },
        { t: 's', v: 'required' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'required');
    assert.notEqual(products[0]?.name, 'true');
    assert.equal('phone_number_collection' in (products[0] ?? {}), false);
    assert.equal('name_collection' in (products[0] ?? {}), false);
    assert.equal('billing_address_collection' in (products[0] ?? {}), false);
    assert.equal('phone' in (products[0] ?? {}), false);
    assert.equal('phone_number_collection' in (products[0]?.metadata ?? {}), false);
    assert.equal('billing_address_collection' in (products[0]?.metadata ?? {}), false);
  });
});

describe('syncProductsToStripe remaining promo/capture/collection isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('omits allow_promotion_codes so Checkout never accepts SAVE20 and never creates a promotion code', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-promo-code-sync-'));
    try {
      const filePath = path.join(dir, 'promo-code.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'allow_promotion_codes', 'Promotion Code', 'promo_code'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 'b', v: true },
          { t: 's', v: 'SAVE20' },
          { t: 's', v: 'promo_live' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 800);
      assert.equal('allow_promotion_codes' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('discounts' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('promotion_code' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('allow_promotion_codes' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdPromotionCodes.length, 0);
      assert.equal(mockStripe.createdCoupons.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('allow_promotion_codes' in (metadata ?? {}), false);
      assert.equal('promotion_code' in (metadata ?? {}), false);
      assert.equal('promo_code' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mints a 1000-cent price with no capture_method and never creates a manual-capture PaymentIntent', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-capture-method-sync-'));
    try {
      const filePath = path.join(dir, 'capture-method.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'capture_method', 'Capture Method', 'manual capture'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'manual' },
          { t: 's', v: 'manual' },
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
      assert.equal('capture_method' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('payment_intent_data' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('setup_future_usage' in (mockStripe.createdPrices[0] ?? {}), false);
      const paymentIntentData = mockStripe.createdPrices[0]?.payment_intent_data as
        | { capture_method?: string }
        | undefined;
      assert.notEqual(paymentIntentData?.capture_method, 'manual');
      assert.equal(paymentIntentData, undefined);
      assert.equal(mockStripe.createdPaymentIntents.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('capture_method' in (metadata ?? {}), false);
      assert.equal('manual_capture' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits phone/name/billing collection so Checkout never requires a phone or billing address', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-collection-sync-'));
    try {
      const filePath = path.join(dir, 'checkout-collection.xlsx');
      writeTypedRow(
        filePath,
        [
          'Name',
          'Price',
          'phone_number_collection',
          'name_collection',
          'billing_address_collection',
        ],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 'b', v: true },
          { t: 'b', v: true },
          { t: 's', v: 'required' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('phone_number_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('name_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('billing_address_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('phone_number_collection' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('billing_address_collection' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('automatic_tax' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('tax_id_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const phone = mockStripe.createdPrices[0]?.phone_number_collection as
        | { enabled?: boolean }
        | undefined;
      assert.notEqual(phone?.enabled, true);
      assert.equal(phone, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('phone_number_collection' in (metadata ?? {}), false);
      assert.equal('billing_address_collection' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits allow_promotion_codes, capture_method, and collection flags', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-promo-capture-collection-update-'));
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'allow_promotion_codes',
          'Promotion Code',
          'promo_code',
          'capture_method',
          'Capture Method',
          'manual capture',
          'phone_number_collection',
          'name_collection',
          'billing_address_collection',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 'b', v: true },
          { t: 's', v: 'SAVE20' },
          { t: 's', v: 'promo_live' },
          { t: 's', v: 'manual' },
          { t: 's', v: 'manual' },
          { t: 'b', v: true },
          { t: 'b', v: true },
          { t: 'b', v: true },
          { t: 's', v: 'required' },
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
      assert.equal('allow_promotion_codes' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('promotion_code' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('discounts' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('capture_method' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('payment_intent_data' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('phone_number_collection' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('name_collection' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('billing_address_collection' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdPromotionCodes.length, 0);
      assert.equal(mockStripe.createdCoupons.length, 0);
      assert.equal(mockStripe.createdPaymentIntents.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      assert.equal(mockStripe.createdPrices.length, 0);
      assert.equal(mockStripe.createdProducts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
