import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-cin7-unleashed-'));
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

describe('parseProductCatalog Cin7 Core and Unleashed headers', () => {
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

  it('maps Cin7 Core PriceTier1 instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      [
        'ProductCode',
        'Name',
        'Category',
        'Type',
        'AverageCost',
        'PurchaseTier1',
        'PriceTier1',
        'PriceTier2',
      ],
      [['MUG-TRAVEL', 'Travel Mug', 'Drinkware', 'Stock', 8.5, 9.1, 24.99, 18]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 8.5);
    assert.notEqual(products[0]?.price, 9.1);
    assert.notEqual(products[0]?.price, 18);
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
    assert.equal(products[0]?.category, 'Drinkware');
  });

  it('maps Cin7 Core inventory-list CSV PriceTier1', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-cin7-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'inventory-list.csv');
    fs.writeFileSync(
      filePath,
      'ProductCode,Name,Category,Brand,Type,AverageCost,PurchaseTier1,PriceTier1\n' +
        'SW-MUG-1,Ceramic Mug,Kitchen,Acme,Stock,6.4,7,20\n'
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

  it('maps Unleashed Default Sell Price instead of Unnamed Product at $0', async () => {
    const filePath = writeWorkbook(
      [
        'Product Code',
        'Product Description',
        'Default Purchase Price',
        'Last Cost',
        'Default Sell Price',
        'Minimum Sell Price',
        'Notes',
      ],
      [['CBL-USB-C-2M', 'USB-C Cable 2 m', 4.2, 3.8, 12.99, 10, 'In-wall rated']]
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
    assert.notEqual(products[0]?.price, 10);
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
  });

  it('maps Unleashed CSV Product Description + Default Sell Price', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-unleashed-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'products.csv');
    fs.writeFileSync(
      filePath,
      'Product Code,Product Description,Default Purchase Price,Default Sell Price\n' +
        'CONSULT-HR,Consulting Hour,80,150\n'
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

  it('prefers documented Price over PriceTier1 / Default Sell Price when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'PriceTier1', 'Default Sell Price'],
      [['Canonical', 10, 99, 88]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
