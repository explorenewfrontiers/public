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
  const createdMeters: Array<Record<string, unknown>> = [];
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
    billing: {
      meters: {
        create: async (data: Record<string, unknown>) => {
          createdMeters.push(data);
          return { id: `mtr_${createdMeters.length}`, ...data };
        },
      },
    },
  };

  return {
    stripe: stripe as unknown as Stripe,
    createdProducts,
    createdPrices,
    updatedProducts,
    createdMeters,
    retrieveById,
    retrieveCalls,
  };
}

describe('parseProductCatalog remaining metered/tax-rate/destination isolation', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-catalog-metered-tax-dest-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores Metered / usage_type / Usage Type / aggregate_usage / transform_usage and still reads Name/Price', async () => {
    const filePath = path.join(tmpDir, 'metered.xlsx');
    writeTypedRow(
      filePath,
      [
        'Name',
        'Price',
        'Metered',
        'usage_type',
        'Usage Type',
        'aggregate_usage',
        'transform_usage',
        'Meter ID',
      ],
      [
        { t: 's', v: 'API Calls' },
        { t: 'n', v: 10 },
        { t: 'b', v: true },
        { t: 's', v: 'metered' },
        { t: 's', v: 'metered' },
        { t: 's', v: 'sum' },
        { t: 'n', v: 1000 },
        { t: 's', v: 'mtr_api_calls' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'API Calls');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'metered');
    assert.notEqual(products[0]?.sku, 'mtr_api_calls');
    assert.equal('metered' in (products[0] ?? {}), false);
    assert.equal('usage_type' in (products[0] ?? {}), false);
    assert.equal('aggregate_usage' in (products[0] ?? {}), false);
    assert.equal('transform_usage' in (products[0] ?? {}), false);
    assert.equal('meter' in (products[0] ?? {}), false);
    assert.equal('metered' in (products[0]?.metadata ?? {}), false);
    assert.equal('usage_type' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores Tax Rate / tax_rates / Tax Rate ID', async () => {
    const filePath = path.join(tmpDir, 'tax-rate.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Tax Rate', 'tax_rates', 'Tax Rate ID'],
      [
        { t: 's', v: 'Ceramic Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'txr_us_ca' },
        { t: 's', v: 'txr_us_ny' },
        { t: 's', v: 'txr_eu_vat' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'txr_us_ca');
    assert.notEqual(products[0]?.sku, 'txr_eu_vat');
    assert.equal('tax_rate' in (products[0] ?? {}), false);
    assert.equal('tax_rates' in (products[0] ?? {}), false);
    assert.equal('tax_rate_id' in (products[0] ?? {}), false);
    assert.equal('tax_code' in (products[0] ?? {}), false);
    assert.equal('tax_rates' in (products[0]?.metadata ?? {}), false);
    assert.equal('tax_rate_id' in (products[0]?.metadata ?? {}), false);
  });

  it('ignores Destination / on_behalf_of / Connected Account and keeps the list Price', async () => {
    const filePath = path.join(tmpDir, 'destination.xlsx');
    writeTypedRow(
      filePath,
      ['Name', 'Price', 'Destination', 'on_behalf_of', 'Connected Account'],
      [
        { t: 's', v: 'Marketplace Mug' },
        { t: 'n', v: 10 },
        { t: 's', v: 'acct_connected' },
        { t: 's', v: 'acct_seller' },
        { t: 's', v: 'acct_vendor' },
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products[0]?.name, 'Marketplace Mug');
    assert.equal(products[0]?.price, 10);
    assert.notEqual(products[0]?.name, 'acct_connected');
    assert.notEqual(products[0]?.id, 'acct_connected');
    assert.notEqual(products[0]?.sku, 'acct_seller');
    assert.equal('destination' in (products[0] ?? {}), false);
    assert.equal('on_behalf_of' in (products[0] ?? {}), false);
    assert.equal('connected_account' in (products[0] ?? {}), false);
    assert.equal('transfer_data' in (products[0] ?? {}), false);
    assert.equal('destination' in (products[0]?.metadata ?? {}), false);
    assert.equal('on_behalf_of' in (products[0]?.metadata ?? {}), false);
  });
});

describe('syncProductsToStripe remaining metered/tax-rate/destination isolation', () => {
  before(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });

  after(() => {
    mock.restoreAll();
  });

  it('mints a one-time 1000-cent price with no metered recurring, aggregate_usage, or billing meter', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-metered-sync-'));
    try {
      const filePath = path.join(dir, 'metered.xlsx');
      writeTypedRow(
        filePath,
        [
          'Name',
          'Price',
          'Metered',
          'usage_type',
          'aggregate_usage',
          'transform_usage',
          'Meter ID',
        ],
        [
          { t: 's', v: 'API Calls' },
          { t: 'n', v: 10 },
          { t: 'b', v: true },
          { t: 's', v: 'metered' },
          { t: 's', v: 'sum' },
          { t: 'n', v: 1000 },
          { t: 's', v: 'mtr_api_calls' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'API Calls');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('recurring' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('usage_type' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('aggregate_usage' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('transform_usage' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('meter' in (mockStripe.createdPrices[0] ?? {}), false);
      const recurring = mockStripe.createdPrices[0]?.recurring as
        | { usage_type?: string; meter?: string; aggregate_usage?: string }
        | undefined;
      assert.notEqual(recurring?.usage_type, 'metered');
      assert.notEqual(recurring?.meter, 'mtr_api_calls');
      assert.notEqual(recurring?.aggregate_usage, 'sum');
      assert.equal(mockStripe.createdMeters.length, 0);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('usage_type' in (metadata ?? {}), false);
      assert.equal('meter_id' in (metadata ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits tax_rates so the minted price does not attach Excel Tax Rate IDs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-tax-rate-sync-'));
    try {
      const filePath = path.join(dir, 'tax-rate.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Tax Rate', 'tax_rates', 'Tax Rate ID'],
        [
          { t: 's', v: 'Ceramic Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'txr_us_ca' },
          { t: 's', v: 'txr_us_ny' },
          { t: 's', v: 'txr_eu_vat' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Ceramic Mug');
      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('tax_rates' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('tax_rate' in (mockStripe.createdPrices[0] ?? {}), false);
      const taxRates = mockStripe.createdPrices[0]?.tax_rates as string[] | undefined;
      assert.equal(taxRates, undefined);
      assert.notEqual(JSON.stringify(taxRates ?? []), JSON.stringify(['txr_us_ca']));
      assert.notEqual(JSON.stringify(taxRates ?? []), JSON.stringify(['txr_eu_vat']));
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('tax_rates' in (metadata ?? {}), false);
      assert.equal('tax_rate_id' in (metadata ?? {}), false);
      assert.equal('tax_code' in (mockStripe.createdProducts[0] ?? {}), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits on_behalf_of and destination so the minted price does not route to the connected account', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-dest-sync-'));
    try {
      const filePath = path.join(dir, 'destination.xlsx');
      writeTypedRow(
        filePath,
        ['Name', 'Price', 'Destination', 'on_behalf_of', 'Connected Account'],
        [
          { t: 's', v: 'Marketplace Mug' },
          { t: 'n', v: 10 },
          { t: 's', v: 'acct_connected' },
          { t: 's', v: 'acct_seller' },
          { t: 's', v: 'acct_vendor' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(mockStripe.createdPrices.length, 1);
      assert.equal(mockStripe.createdPrices[0]?.unit_amount, 1000);
      assert.equal('on_behalf_of' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('destination' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.equal('transfer_data' in (mockStripe.createdPrices[0] ?? {}), false);
      assert.notEqual(
        (mockStripe.createdPrices[0] as { on_behalf_of?: string })?.on_behalf_of,
        'acct_seller'
      );
      assert.notEqual(
        (mockStripe.createdPrices[0] as { destination?: string })?.destination,
        'acct_connected'
      );
      const transferData = mockStripe.createdPrices[0]?.transfer_data as
        | { destination?: string }
        | undefined;
      assert.notEqual(transferData?.destination, 'acct_connected');
      assert.equal(transferData, undefined);
      const metadata = mockStripe.createdPrices[0]?.metadata as
        | Record<string, string>
        | undefined;
      assert.equal('destination' in (metadata ?? {}), false);
      assert.equal('on_behalf_of' in (metadata ?? {}), false);
      assert.equal('connected_account' in (metadata ?? {}), false);
      assert.equal(mockStripe.createdProducts.length, 1);
      assert.equal(mockStripe.createdProducts[0]?.name, 'Marketplace Mug');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates an ID-row name but omits metered usage, tax_rates, and destination routing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-metered-tax-dest-update-'));
    try {
      const filePath = path.join(dir, 'update.xlsx');
      writeTypedRow(
        filePath,
        [
          'ID',
          'Name',
          'Price',
          'Metered',
          'usage_type',
          'Tax Rate ID',
          'Destination',
          'on_behalf_of',
        ],
        [
          { t: 's', v: 'prod_live' },
          { t: 's', v: 'API Calls' },
          { t: 'n', v: 10 },
          { t: 'b', v: true },
          { t: 's', v: 'metered' },
          { t: 's', v: 'txr_eu_vat' },
          { t: 's', v: 'acct_connected' },
          { t: 's', v: 'acct_seller' },
        ]
      );
      const products = await parseProductCatalog(filePath);
      const mockStripe = createMockStripe();
      mockStripe.retrieveById.prod_live = {
        id: 'prod_live',
        name: 'Live API',
      };

      const result = await syncProductsToStripe(products, mockStripe.stripe);

      assert.equal(result.updated.length, 1);
      assert.equal(result.created.length, 0);
      assert.equal(mockStripe.updatedProducts[0]?.name, 'API Calls');
      assert.equal('usage_type' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('tax_rates' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('on_behalf_of' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('destination' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal('transfer_data' in (mockStripe.updatedProducts[0] ?? {}), false);
      assert.equal(mockStripe.createdMeters.length, 0);
      assert.equal(mockStripe.createdPrices.length, 0);
      assert.equal(mockStripe.createdProducts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
