import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-d365-exact-'));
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

describe('parseProductCatalog Dynamics 365 F&O and Exact Online headers', () => {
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

  it('maps D365 F&O Released products V2 SALESPRICE instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      [
        'ITEMNUMBER',
        'SEARCHNAME',
        'PURCHASEPRICE',
        'UNITCOST',
        'SALESPRICE',
        'SALESUNITSYMBOL',
      ],
      [['MUG-TRAVEL', 'Travel Mug', 8.5, 6.2, 24.99, 'ea']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 8.5);
    assert.notEqual(products[0]?.price, 6.2);
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
    assert.equal(products[0]?.id, '');
  });

  it('maps D365 F&O Products V2 SalesPrice and ProductName', async () => {
    const filePath = writeWorkbook(
      ['ProductNumber', 'ProductName', 'ProductDescription', 'SalesPrice'],
      [['SW-MUG-1', 'Ceramic Mug', 'Stoneware 12 oz', 20]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.description, 'Stoneware 12 oz');
    assert.equal(products[0]?.price, 20);
    assert.notEqual(products[0]?.price, 0);
  });

  it('maps Exact Online Items SalesPrice instead of Unnamed Product at $0', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-exact-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'items.csv');
    fs.writeFileSync(
      filePath,
      'ID,Code,Description,CostPriceStandard,CostPriceNew,SalesPrice,SalesCurrency\n' +
        'a1b2c3d4-e5f6-7890-abcd-ef1234567890,CBL-USB-C-2M,USB-C Cable 2 m,4.2,3.8,12.99,USD\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable 2 m');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 4.2);
    assert.notEqual(products[0]?.price, 3.8);
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
    assert.equal(products[0]?.currency, 'usd');
    assert.notEqual(products[0]?.name, 'a1b2c3d4-e5f6-7890-abcd-ef1234567890');
  });

  it('maps Exact Online DefaultSalesPrice when SalesPrice is empty', async () => {
    const filePath = writeWorkbook(
      ['Code', 'Description', 'DefaultSalesPrice', 'CostPriceStandard'],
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

  it('prefers documented Price over SalesPrice / DefaultSalesPrice when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'SalesPrice', 'SALESPRICE', 'DefaultSalesPrice'],
      [['Canonical', 10, 99, 88, 77]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
