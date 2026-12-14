import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-salesforce-'));
  tmpDirs.push(dir);
  const filePath = path.join(dir, 'catalog.xlsx');
  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Products');
  XLSX.writeFile(workbook, filePath);
  return filePath;
}

after(() => {
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('parseProductCatalog Salesforce headers', () => {
  it('still reads the documented Name/Price header', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'Currency', 'SKU'],
      [['Mug', 12.5, 'usd', 'MUG-1']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Mug');
    assert.equal(products[0]?.price, 12.5);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.sku, 'MUG-1');
  });

  it('maps Salesforce PricebookEntry UnitPrice instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      ['Id', 'Name', 'ProductCode', 'UnitPrice', 'IsActive', 'CurrencyIsoCode'],
      [['01u5e00000ABC123AAA', 'Travel Mug', 'MUG-TRAVEL', 24.99, 'TRUE', 'USD']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
    // Salesforce Id must not be treated as a Stripe product id.
    assert.equal(products[0]?.id, '');
  });

  it('maps Salesforce Data Loader PricebookEntry CSV download', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-salesforce-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'PricebookEntry.csv');
    fs.writeFileSync(
      filePath,
      'Id,Name,ProductCode,UnitPrice,IsActive,CurrencyIsoCode\n' +
        '01u5e00000CABLE01AAA,USB-C Cable 2 m,CBL-USB-C-2M,12.99,TRUE,USD\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable 2 m');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
    assert.equal(products[0]?.id, '');
  });

  it('maps Product2.Name from a PricebookEntry relationship query', async () => {
    const filePath = writeWorkbook(
      ['Product2.Name', 'Product2.ProductCode', 'UnitPrice', 'CurrencyIsoCode'],
      [['Consulting Hour', 'CONSULT-HR', 150, 'USD']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Consulting Hour');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 150);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.sku, 'CONSULT-HR');
  });

  it('prefers documented Price over UnitPrice when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'UnitPrice'],
      [['Canonical', 10, 99]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
