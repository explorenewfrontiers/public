import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-xero-amazon-'));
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

describe('parseProductCatalog Xero / Amazon headers', () => {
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

  it('maps Xero ItemName + SalesUnitPrice instead of Unnamed Product at $0', async () => {
    const filePath = writeWorkbook(
      ['ItemCode', 'ItemName', 'PurchasesUnitPrice', 'SalesUnitPrice'],
      [['MUG-TRAVEL', 'Travel Mug', 8.5, 24.99]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 8.5);
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
  });

  it('maps Xero CSV *ItemCode header used by Products & services export', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-xero-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'InventoryItems.csv');
    fs.writeFileSync(
      filePath,
      '*ItemCode,ItemName,PurchasesUnitPrice,SalesUnitPrice\nCONSULT-HR,Consulting Hour,80,150\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Consulting Hour');
    assert.equal(products[0]?.price, 150);
    assert.equal(products[0]?.sku, 'CONSULT-HR');
  });

  it('maps Amazon item_name + standard_price instead of Unnamed Product at $0', async () => {
    const filePath = writeWorkbook(
      ['item_sku', 'item_name', 'standard_price', 'main_image_url'],
      [['CBL-USB-C-2M', 'USB-C Cable 2 m', 12.99, 'https://cdn.example/cable.png']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable 2 m');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
    assert.equal(products[0]?.image_url, 'https://cdn.example/cable.png');
  });

  it('prefers documented Price over SalesUnitPrice / standard_price when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'SalesUnitPrice', 'standard_price'],
      [['Canonical', 10, 99, 50]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
