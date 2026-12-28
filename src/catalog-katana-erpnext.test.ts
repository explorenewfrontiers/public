import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-katana-erpnext-'));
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

describe('parseProductCatalog Katana and ERPNext headers', () => {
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

  it('maps Katana Default sales price instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      [
        'Katana ID',
        'Product name',
        'Variant code / SKU',
        'Category',
        'Default purchase price',
        'Default sales price',
        'Additional info',
      ],
      [[48291, 'Travel Mug', 'MUG-TRAVEL', 'Drinkware', 8.5, 24.99, 'Double-wall steel']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 8.5);
    assert.notEqual(products[0]?.price, 48291);
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
    assert.equal(products[0]?.category, 'Drinkware');
    assert.equal(products[0]?.description, 'Double-wall steel');
  });

  it('maps Katana product CSV Default sales price', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-katana-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'products.csv');
    fs.writeFileSync(
      filePath,
      'Product name,Variant code/SKU,Category,Default purchase price,Default sales price\n' +
        'Ceramic Mug,SW-MUG-1,Kitchen,6.4,20\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 20);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 6.4);
    assert.equal(products[0]?.sku, 'SW-MUG-1');
  });

  it('maps ERPNext Standard Selling Rate instead of Unnamed Product at $0', async () => {
    const filePath = writeWorkbook(
      [
        'Item Code',
        'Item Name',
        'Item Group',
        'Valuation Rate',
        'Last Purchase Rate',
        'Standard Selling Rate',
        'Description',
      ],
      [['CBL-USB-C-2M', 'USB-C Cable 2 m', 'Products', 4.2, 3.8, 12.99, 'In-wall rated']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable 2 m');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.description, 'In-wall rated');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 4.2);
    assert.notEqual(products[0]?.price, 3.8);
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
  });

  it('maps ERPNext CSV item_name + standard_rate field names', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-erpnext-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'item.csv');
    fs.writeFileSync(
      filePath,
      'item_code,item_name,item_group,valuation_rate,standard_rate\n' +
        'CONSULT-HR,Consulting Hour,Services,80,150\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Consulting Hour');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 150);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 80);
    assert.equal(products[0]?.sku, 'CONSULT-HR');
  });

  it('prefers documented Price over Default sales price / Standard Selling Rate when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'Default sales price', 'Standard Selling Rate'],
      [['Canonical', 10, 99, 88]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
