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
    retrieveById,
    retrieveCalls,
  };
}

describe('parseProductCatalog remaining checkout custom-fields/email/quantity isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'stripe-catalog-checkout-custom-fields-email-quantity-')
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores custom_fields / custom_field and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'custom-fields.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'custom_fields',
        'custom_field',
        'Custom Fields',
        'Custom Field',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        {
          t: 's',
          v: '[{"key":"po_number","label":{"type":"custom","custom":"PO Number"},"type":"text"}]',
        },
        { t: 's', v: 'po_number' },
        { t: 's', v: 'PO Number' },
        { t: 's', v: 'po_number' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'PO Number');
    assert.notEqual(products[0]?.name, 'po_number');
    assert.notEqual(products[0]?.sku, 'po_number');
    assert.equal('custom_fields' in (products[0] ?? {}), false);
    assert.equal('custom_field' in (products[0] ?? {}), false);
    assert.equal('custom_text' in (products[0] ?? {}), false);
    assert.equal('session_metadata' in (products[0] ?? {}), false);
    assert.equal('custom_fields' in (products[0]?.metadata ?? {}), false);
    assert.equal('custom_field' in (products[0]?.metadata ?? {}), false);
    assert.equal('po_number' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores customer_email / customer and does not treat them as identity', async () => {
    const filePath = path.join(tmpDir, 'customer-email.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'customer_email',
        'customer',
        'Customer Email',
        'Customer',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'buyer@example.com' },
        { t: 's', v: 'cus_existing' },
        { t: 's', v: 'buyer@example.com' },
        { t: 's', v: 'cus_existing' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'buyer@example.com');
    assert.notEqual(products[0]?.name, 'cus_existing');
    assert.notEqual(products[0]?.sku, 'buyer@example.com');
    assert.notEqual(products[0]?.id, 'cus_existing');
    assert.equal('customer_email' in (products[0] ?? {}), false);
    assert.equal('customer' in (products[0] ?? {}), false);
    assert.equal('customer_creation' in (products[0] ?? {}), false);
    assert.equal('customer_email' in (products[0]?.metadata ?? {}), false);
    assert.equal('customer' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores adjustable_quantity / optional_items and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'adjustable-quantity.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'adjustable_quantity',
        'optional_items',
        'Adjustable Quantity',
        'Optional Items',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: '{"enabled":true,"minimum":1,"maximum":10}' },
        { t: 's', v: '[{"price":"price_addon","quantity":1}]' },
        { t: 's', v: '{"enabled":true,"minimum":1,"maximum":10}' },
        { t: 's', v: '[{"price":"price_addon","quantity":1}]' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.sku, 'price_addon');
    assert.equal('adjustable_quantity' in (products[0] ?? {}), false);
    assert.equal('optional_items' in (products[0] ?? {}), false);
    assert.equal('quantity' in (products[0] ?? {}), false);
    assert.equal('adjustable_quantity' in (products[0]?.metadata ?? {}), false);
    assert.equal('optional_items' in (products[0]?.metadata ?? {}), false);
  });
});

describe('syncProductsToStripe remaining checkout custom-fields/email/quantity isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('omits custom_fields so Checkout never collects extra merchant form fields', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-custom-fields-sync-'));
    try {
      const filePath = path.join(dir, 'custom-fields.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'custom_fields', 'custom_field'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          {
            t: 's',
            v: '[{"key":"po_number","label":{"type":"custom","custom":"PO Number"},"type":"text"}]',
          },
          { t: 's', v: 'po_number' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('custom_fields' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('custom_field' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('custom_text' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('custom_fields' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const customFields = mockStripe.createdPrices[0]?.custom_fields as
        | Array<{ key?: string }>
        | undefined;
      assert.equal(
        Array.isArray(customFields) && customFields.some((field) => field.key === 'po_number'),
        false
      );
      assert.equal(customFields, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('custom_fields' in (metadata ?? {}), false);
      assert.equal('po_number' in (metadata ?? {}), false);
      const productMetadata = mockStripe.createdProducts[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('custom_fields' in (productMetadata ?? {}), false);
      assert.equal('po_number' in (productMetadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits customer_email / customer so Checkout never prefills a buyer or attached Customer', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-customer-email-sync-'));
    try {
      const filePath = path.join(dir, 'customer-email.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'customer_email', 'customer'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'buyer@example.com' },
          { t: 's', v: 'cus_existing' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('customer_email' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('customer' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('customer_creation' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.notEqual(mockStripe.createdPrices[0]?.customer_email, 'buyer@example.com');
      assert.notEqual(mockStripe.createdPrices[0]?.customer, 'cus_existing');
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      assert.equal(mockStripe.createdCustomers.length, 0);
      const productMetadata = mockStripe.createdProducts[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('customer_email' in (productMetadata ?? {}), false);
      assert.equal('customer' in (productMetadata ?? {}), false);
      const priceMetadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('customer_email' in (priceMetadata ?? {}), false);
      assert.notEqual(priceMetadata?.sku, 'buyer@example.com');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits adjustable_quantity / optional_items so Checkout never lets buyers change qty or add add-ons', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-adjustable-quantity-sync-'));
    try {
      const filePath = path.join(dir, 'adjustable-quantity.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'adjustable_quantity', 'optional_items'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: '{"enabled":true,"minimum":1,"maximum":10}' },
          { t: 's', v: '[{"price":"price_addon","quantity":1}]' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('adjustable_quantity' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('optional_items' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('transform_quantity' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const adjustable = mockStripe.createdPrices[0]?.adjustable_quantity as
        | { enabled?: boolean; maximum?: number }
        | undefined;
      assert.equal(adjustable?.enabled === true && adjustable?.maximum === 10, false);
      assert.equal(adjustable, undefined);
      const optionalItems = mockStripe.createdPrices[0]?.optional_items as
        | Array<{ price?: string }>
        | undefined;
      assert.equal(
        Array.isArray(optionalItems) && optionalItems.some((item) => item.price === 'price_addon'),
        false
      );
      assert.equal(optionalItems, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('adjustable_quantity' in (metadata ?? {}), false);
      assert.equal('optional_items' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits custom_fields, customer_email, and adjustable_quantity', async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'catalog-checkout-custom-fields-email-quantity-update-')
    );
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'custom_fields',
          'custom_field',
          'customer_email',
          'customer',
          'adjustable_quantity',
          'optional_items',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          {
            t: 's',
            v: '[{"key":"po_number","label":{"type":"custom","custom":"PO Number"},"type":"text"}]',
          },
          { t: 's', v: 'po_number' },
          { t: 's', v: 'buyer@example.com' },
          { t: 's', v: 'cus_existing' },
          { t: 's', v: '{"enabled":true,"minimum":1,"maximum":10}' },
          { t: 's', v: '[{"price":"price_addon","quantity":1}]' },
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
      assert.equal('custom_fields' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('custom_field' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('customer_email' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('customer' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('adjustable_quantity' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('optional_items' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdCustomers.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      assert.equal(mockStripe.createdPrices.length, 0);
      assert.equal(mockStripe.createdProducts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
