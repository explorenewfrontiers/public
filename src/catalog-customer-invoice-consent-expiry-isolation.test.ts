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
  const createdInvoices: Array<Record<string, unknown>> = [];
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
    invoices: {
      create: async (data: Record<string, unknown>) => {
        const invoice = { id: `in_${createdInvoices.length + 1}`, ...data };
        createdInvoices.push(invoice);
        return invoice;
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
    createdInvoices,
    retrieveById,
    retrieveCalls,
  };
}

describe('parseProductCatalog remaining customer/invoice/consent/expiry isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'stripe-catalog-customer-invoice-consent-expiry-')
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores customer_creation / invoice_creation / invoice_data and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'customer-invoice.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'customer_creation',
        'invoice_creation',
        'invoice_data',
        'Customer Creation',
        'Invoice Creation',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'always' },
        { t: 'b', v: true },
        { t: 's', v: '{"description":"Mug invoice"}' },
        { t: 's', v: 'always' },
        { t: 'b', v: true },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'always');
    assert.notEqual(products[0]?.name, 'Mug invoice');
    assert.equal('customer_creation' in (products[0] ?? {}), false);
    assert.equal('invoice_creation' in (products[0] ?? {}), false);
    assert.equal('invoice_data' in (products[0] ?? {}), false);
    assert.equal('customer' in (products[0] ?? {}), false);
    assert.equal('customer_creation' in (products[0]?.metadata ?? {}), false);
    assert.equal('invoice_creation' in (products[0]?.metadata ?? {}), false);
    assert.equal('invoice_data' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores consent_collection / terms_of_service and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'consent-collection.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'consent_collection',
        'terms_of_service',
        'Terms of Service',
        'Consent Collection',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: '{"terms_of_service":"required"}' },
        { t: 's', v: 'required' },
        { t: 's', v: 'required' },
        { t: 'b', v: true },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'required');
    assert.notEqual(products[0]?.price, 0);
    assert.equal('consent_collection' in (products[0] ?? {}), false);
    assert.equal('terms_of_service' in (products[0] ?? {}), false);
    assert.equal('consent' in (products[0] ?? {}), false);
    assert.equal('consent_collection' in (products[0]?.metadata ?? {}), false);
    assert.equal('terms_of_service' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores expires_at / after_expiration / recovery and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'checkout-expiry.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'expires_at',
        'after_expiration',
        'recovery',
        'Expires At',
        'After Expiration',
      ],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 'n', v: 1767225600 },
        { t: 's', v: '{"recovery":{"enabled":true}}' },
        { t: 'b', v: true },
        { t: 'n', v: 1767225600 },
        { t: 's', v: '{"recovery":{"enabled":true}}' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.price, 1767225600);
    assert.notEqual(products[0]?.name, '1767225600');
    assert.equal('expires_at' in (products[0] ?? {}), false);
    assert.equal('after_expiration' in (products[0] ?? {}), false);
    assert.equal('recovery' in (products[0] ?? {}), false);
    assert.equal('expires_at' in (products[0]?.metadata ?? {}), false);
    assert.equal('after_expiration' in (products[0]?.metadata ?? {}), false);
    assert.equal('recovery' in (products[0]?.metadata ?? {}), false);
  });
});

describe('syncProductsToStripe remaining customer/invoice/consent/expiry isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('omits customer_creation / invoice_creation so Checkout never creates a Customer or Invoice', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-customer-invoice-sync-'));
    try {
      const filePath = path.join(dir, 'customer-invoice.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'customer_creation', 'invoice_creation', 'invoice_data'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'always' },
          { t: 'b', v: true },
          { t: 's', v: '{"description":"Mug invoice"}' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('customer_creation' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('invoice_creation' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('invoice_data' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('customer_creation' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('invoice_creation' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('billing_address_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('automatic_tax' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdCustomers.length, 0);
      assert.equal(mockStripe.createdInvoices.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const invoiceCreation = mockStripe.createdPrices[0]?.invoice_creation as
        | { enabled?: boolean; invoice_data?: { description?: string } }
        | undefined;
      assert.notEqual(invoiceCreation?.enabled, true);
      assert.equal(invoiceCreation, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('customer_creation' in (metadata ?? {}), false);
      assert.equal('invoice_creation' in (metadata ?? {}), false);
      assert.equal('invoice_data' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits consent_collection so Checkout never requires terms of service', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-consent-sync-'));
    try {
      const filePath = path.join(dir, 'consent-collection.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'consent_collection', 'terms_of_service'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: '{"terms_of_service":"required"}' },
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
      assert.equal('consent_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('terms_of_service' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('consent_collection' in (mockStripe.createdProducts[0] ?? {}), false);
      assert.equal('phone_number_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('name_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('billing_address_collection' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const consent = mockStripe.createdPrices[0]?.consent_collection as
        | { terms_of_service?: string }
        | undefined;
      assert.notEqual(consent?.terms_of_service, 'required');
      assert.equal(consent, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('consent_collection' in (metadata ?? {}), false);
      assert.equal('terms_of_service' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits expires_at / after_expiration so Checkout never expires or recovers abandoned sessions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-expiry-sync-'));
    try {
      const filePath = path.join(dir, 'checkout-expiry.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'expires_at', 'after_expiration', 'recovery'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 'n', v: 1767225600 },
          { t: 's', v: '{"recovery":{"enabled":true}}' },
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
      assert.notEqual(mockStripe.createdPrices[0]?.unit_amount, 1767225600);
      assert.equal('expires_at' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('after_expiration' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('recovery' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('cancel_at' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('billing_cycle_anchor' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      const afterExpiration = mockStripe.createdPrices[0]?.after_expiration as
        | { recovery?: { enabled?: boolean } }
        | undefined;
      assert.notEqual(afterExpiration?.recovery?.enabled, true);
      assert.equal(afterExpiration, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('expires_at' in (metadata ?? {}), false);
      assert.equal('after_expiration' in (metadata ?? {}), false);
      assert.equal('recovery' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits customer_creation, consent_collection, and expires_at', async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'catalog-customer-invoice-consent-expiry-update-')
    );
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'customer_creation',
          'invoice_creation',
          'invoice_data',
          'consent_collection',
          'terms_of_service',
          'expires_at',
          'after_expiration',
          'recovery',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'always' },
          { t: 'b', v: true },
          { t: 's', v: '{"description":"Mug invoice"}' },
          { t: 's', v: '{"terms_of_service":"required"}' },
          { t: 's', v: 'required' },
          { t: 'n', v: 1767225600 },
          { t: 's', v: '{"recovery":{"enabled":true}}' },
          { t: 'b', v: true },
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
      assert.equal('customer_creation' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('invoice_creation' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('invoice_data' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('consent_collection' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('terms_of_service' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('expires_at' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('after_expiration' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('recovery' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdCustomers.length, 0);
      assert.equal(mockStripe.createdInvoices.length, 0);
      assert.equal(mockStripe.createdCheckoutSessions.length, 0);
      assert.equal(mockStripe.createdPrices.length, 0);
      assert.equal(mockStripe.createdProducts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
