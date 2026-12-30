import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-acumatica-intacct-'));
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

describe('parseProductCatalog Acumatica and Sage Intacct headers', () => {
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

  it('maps Acumatica Stock Items Default Price instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      [
        'Inventory ID',
        'Description',
        'Item Status',
        'AverageCost',
        'CurrentStdCost',
        'LastStdCost',
        'MSRP',
        'Default Price',
      ],
      [['MUG-TRAVEL', 'Travel Mug', 'Active', 8.5, 6.2, 7.1, 29.99, 24.99]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 8.5);
    assert.notEqual(products[0]?.price, 6.2);
    assert.notEqual(products[0]?.price, 7.1);
    assert.notEqual(products[0]?.price, 29.99);
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
    assert.equal(products[0]?.id, '');
  });

  it('maps Acumatica GI/REST DefaultPrice and Item Description', async () => {
    const filePath = writeWorkbook(
      ['InventoryID', 'Item Description', 'DefaultPrice', 'CurrentStdCost'],
      [['SW-MUG-1', 'Ceramic Mug', 20, 9.5]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 20);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 9.5);
    assert.equal(products[0]?.sku, 'SW-MUG-1');
  });

  it('maps Sage Intacct Items BASEPRICE instead of Unnamed Product at $0', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-intacct-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'items.csv');
    fs.writeFileSync(
      filePath,
      'ITEMID,NAME,ITEMTYPE,STANDARD_COST,BASEPRICE\n' +
        'CBL-USB-C-2M,USB-C Cable 2 m,Inventory,4.2,12.99\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable 2 m');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 4.2);
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
    assert.equal(products[0]?.id, '');
  });

  it('maps Sage Intacct list export Base price when BASEPRICE is empty', async () => {
    const filePath = writeWorkbook(
      ['Item ID', 'NAME', 'Base price', 'STANDARD_COST'],
      [['CONSULT-HR', 'Consulting Hour', 150, 80]]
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

  it('prefers documented Price over Default Price / BASEPRICE when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'Default Price', 'DefaultPrice', 'BASEPRICE', 'Base price'],
      [['Canonical', 10, 99, 88, 77, 66]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
