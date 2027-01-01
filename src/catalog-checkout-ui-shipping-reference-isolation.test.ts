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
  const createdShippingRates: Array<Record<string, unknown>> = [];
  const createdCustomers: Array<Record<string, unknown>> = [];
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
    createdCheckoutSessions,
    createdShippingRates,
    createdCustomers,
    retrieveById,
    retrieveCalls,
  };
}

describe('parseProductCatalog remaining checkout ui/shipping/reference isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'stripe-catalog-checkout-ui-shipping-reference-')
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores ui_mode / return_url / redirect_on_completion and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'checkout-ui.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'ui_mode',
        'return_url',
        'redirect_on_completion',
        'UI Mode',
        'Return URL',
        'Redirect On Completion',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'embedded' },
        { t: 's', v: 'https://merchant.example/checkout/return' },
        { t: 's', v: 'never' },
        { t: 's', v: 'embedded' },
        { t: 's', v: 'https://merchant.example/checkout/return' },
        { t: 's', v: 'never' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'embedded');
    assert.notEqual(products[0]?.name, 'never');
    assert.notEqual(products[0]?.image_url, 'https://merchant.example/checkout/return');
    assert.equal('ui_mode' in (products[0] ?? {}), false);
    assert.equal('return_url' in (products[0] ?? {}), false);
    assert.equal('redirect_on_completion' in (products[0] ?? {}), false);
    assert.equal('locale' in (products[0] ?? {}), false);
    assert.equal('submit_type' in (products[0] ?? {}), false);
    assert.equal('ui_mode' in (products[0]?.metadata ?? {}), false);
    assert.equal('return_url' in (products[0]?.metadata ?? {}), false);
    assert.equal('redirect_on_completion' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores shipping_address_collection / allowed_countries and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'shipping-address.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'shipping_address_collection',
        'allowed_countries',
        'Shipping Address Collection',
        'Allowed Countries',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: '{"allowed_countries":["US","CA"]}' },
        { t: 's', v: 'US,CA' },
        { t: 's', v: '{"allowed_countries":["US","CA"]}' },
        { t: 's', v: 'US,CA' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'US,CA');
    assert.notEqual(products[0]?.sku, 'US,CA');
    assert.equal('shipping_address_collection' in (products[0] ?? {}), false);
    assert.equal('allowed_countries' in (products[0] ?? {}), false);
    assert.equal('shipping_rates' in (products[0] ?? {}), false);
    assert.equal('shipping_options' in (products[0] ?? {}), false);
    assert.equal('shipping_address_collection' in (products[0]?.metadata ?? {}), false);
    assert.equal('allowed_countries' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores client_reference_id / session metadata and does not copy them onto the product', async () => {
    const filePath = path.join(tmpDir, 'client-reference.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'client_reference_id',
        'session_metadata',
        'Client Reference ID',
        'Session Metadata',
        'metadata',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'order_4821' },
        { t: 's', v: '{"order_id":"order_4821","channel":"web"}' },
        { t: 's', v: 'order_4821' },
        { t: 's', v: '{"order_id":"order_4821","channel":"web"}' },
        { t: 's', v: '{"order_id":"order_4821"}' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'order_4821');
    assert.notEqual(products[0]?.sku, 'order_4821');
    assert.equal('client_reference_id' in (products[0] ?? {}), false);
    assert.equal('session_metadata' in (products[0] ?? {}), false);
    assert.equal('client_reference_id' in (products[0]?.metadata ?? {}), false);
    assert.equal('session_metadata' in (products[0]?.metadata ?? {}), false);
    assert.equal('order_id' in (products[0]?.metadata ?? {}), false);
    assert.equal('channel' in (products[0]?.metadata ?? {}), false);
    assert.notEqual(
      (products[0]?.metadata as Record<string, string> | undefined)?.sku,
      'order_4821'
    );
  });
});

describe('syncProductsToStripe remaining checkout ui/shipping/reference isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('omits ui_mode / return_url / redirect_on_completion so Checkout never embeds or custom-redirects', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-checkout-ui-sync-'));
    try {
      const filePath = path.join(dir, 'checkout-ui.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'ui_mode', 'return_url', 'redirect_on_completion'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'embedded' },
          { t: 's', v: 'https://merchant.example/checkout/return' },
          { t: 's', v: 'never' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('ui_mode' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('return_url' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('redirect_on_completion' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('locale' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('submit_type' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('url' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      assert.notEqual(mockStripe.createdPrices[0]?.ui_mode, 'embedded');
      assert.notEqual(
        mockStripe.createdPrices[0]?.return_url,
        'https://merchant.example/checkout/return'
      );
      assert.notEqual(mockStripe.createdPrices[0]?.redirect_on_completion, 'never');
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('ui_mode' in (metadata ?? {}), false);
      assert.equal('return_url' in (metadata ?? {}), false);
      assert.equal('redirect_on_completion' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits shipping_address_collection / allowed_countries so Checkout never collects a ship-to address', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-shipping-address-sync-'));
    try {
      const filePath = path.join(dir, 'shipping-address.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'shipping_address_collection', 'allowed_countries'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: '{"allowed_countries":["US","CA"]}' },
          { t: 's', v: 'US,CA' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('shipping_address_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('allowed_countries' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('shipping_rates' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('shipping_options' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('shippable' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdShippingRates.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const addressCollection = mockStripe.createdPrices[0]?.shipping_address_collection as
        | { allowed_countries?: string[] }
        | undefined;
      assert.equal(
        Array.isArray(addressCollection?.allowed_countries) &&
          addressCollection?.allowed_countries.includes('US'),
        false
      );
      assert.equal(addressCollection, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('shipping_address_collection' in (metadata ?? {}), false);
      assert.equal('allowed_countries' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits client_reference_id / session metadata so Checkout never correlates to a merchant order', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-client-reference-sync-'));
    try {
      const filePath = path.join(dir, 'client-reference.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'client_reference_id', 'session_metadata', 'metadata'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'order_4821' },
          { t: 's', v: '{"order_id":"order_4821","channel":"web"}' },
          { t: 's', v: '{"order_id":"order_4821"}' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('client_reference_id' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('session_metadata' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.notEqual(mockStripe.createdPrices[0]?.client_reference_id, 'order_4821');
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      assert.equal(mockStripe.createdCustomers.length, 0);
      const productMetadata = mockStripe.createdProducts[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('client_reference_id' in (productMetadata ?? {}), false);
      assert.equal('order_id' in (productMetadata ?? {}), false);
      assert.equal('channel' in (productMetadata ?? {}), false);
      const priceMetadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('client_reference_id' in (priceMetadata ?? {}), false);
      assert.equal('order_id' in (priceMetadata ?? {}), false);
      assert.notEqual(priceMetadata?.sku, 'order_4821');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits ui_mode, shipping_address_collection, and client_reference_id', async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'catalog-checkout-ui-shipping-reference-update-')
    );
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'ui_mode',
          'return_url',
          'redirect_on_completion',
          'shipping_address_collection',
          'allowed_countries',
          'client_reference_id',
          'session_metadata',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'embedded' },
          { t: 's', v: 'https://merchant.example/checkout/return' },
          { t: 's', v: 'never' },
          { t: 's', v: '{"allowed_countries":["US","CA"]}' },
          { t: 's', v: 'US,CA' },
          { t: 's', v: 'order_4821' },
          { t: 's', v: '{"order_id":"order_4821","channel":"web"}' },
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
      assert.equal('ui_mode' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('return_url' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('redirect_on_completion' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(
        'shipping_address_collection' in (mockStripe.updatedProducts[0] ?? {}),
        false
      );
      assert.equal('allowed_countries' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('client_reference_id' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('session_metadata' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdCustomers.length, 0);
      assert.equal(mockStripe.createdShippingRates.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      assert.equal(mockStripe.createdPrices.length, 0);
      assert.equal(mockStripe.createdProducts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
