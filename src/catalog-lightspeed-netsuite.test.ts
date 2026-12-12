import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-lightspeed-netsuite-'));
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

describe('parseProductCatalog Lightspeed / NetSuite headers', () => {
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

  it('maps Lightspeed retail_price instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      [
        'id',
        'handle',
        'sku',
        'name',
        'supply_price',
        'retail_price',
        'tax_name',
      ],
      [['1', 'travel-mug', 'MUG-TRAVEL', 'Travel Mug', 8.5, 24.99, 'GST']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 8.5);
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
  });

  it('maps Lightspeed Retail Price (title case) the same way', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Retail Price', 'SKU'],
      [['Notebook', 18, 'NB-1']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Notebook');
    assert.equal(products[0]?.price, 18);
    assert.notEqual(products[0]?.price, 0);
  });

  it('maps NetSuite Base Price instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Display Name', 'Base Price', 'Purchase Price', 'Cost'],
      [['CONSULT-HR', 'Consulting Hour', 150, 80, 75]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.price, 150);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 80);
    assert.notEqual(products[0]?.price, 75);
  });

  it('prefers NetSuite Online Price over Base Price when both exist', async () => {
    const filePath = writeWorkbook(
      ['Display Name', 'Base Price', 'Online Price'],
      [['USB-C Cable 2 m', 19.99, 12.99]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable 2 m');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 19.99);
  });

  it('prefers documented Price over Lightspeed / NetSuite aliases when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'retail_price', 'Base Price', 'Online Price'],
      [['Canonical', 10, 99, 50, 75]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
