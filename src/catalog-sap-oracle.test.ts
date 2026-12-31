import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-sap-oracle-'));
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

describe('parseProductCatalog SAP and Oracle EBS headers', () => {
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

  it('maps SAP SD NETPR instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      ['MATNR', 'MAKTX', 'STPRS', 'VERPR', 'NETPR', 'WAERS'],
      [['MUG-TRAVEL', 'Travel Mug', 8.5, 7.1, 24.99, 'USD']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 8.5);
    assert.notEqual(products[0]?.price, 7.1);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
    assert.equal(products[0]?.id, '');
  });

  it('maps SAP GUI Net Price / Material Description headers', async () => {
    const filePath = writeWorkbook(
      ['Material Number', 'Material Description', 'Net Price', 'Currency'],
      [['SW-MUG-1', 'Ceramic Mug', 20, 'EUR']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 20);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.sku, 'SW-MUG-1');
    assert.equal(products[0]?.currency, 'eur');
  });

  it('divides SAP NETPR by PEINH so per-100 prices are not 100x overcharged', async () => {
    const filePath = writeWorkbook(
      ['MATNR', 'MAKTX', 'NETPR', 'PEINH', 'WAERS'],
      [['SCR-M3', 'M3 Screw', 250, 100, 'USD']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'M3 Screw');
    assert.equal(products[0]?.price, 2.5);
    assert.notEqual(products[0]?.price, 250);
    assert.notEqual(products[0]?.price, 0);
  });

  it('maps Oracle EBS LIST_PRICE instead of Unnamed Product at $0', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-oracle-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'price_list.csv');
    fs.writeFileSync(
      filePath,
      'ITEM_NUMBER,ITEM_DESCRIPTION,ITEM_COST,LIST_PRICE,CURRENCY_CODE\n' +
        'CBL-USB-C-2M,USB-C Cable 2 m,4.2,12.99,USD\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable 2 m');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 4.2);
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.id, '');
  });

  it('maps Oracle ListPrice / ITEM_DESC when LIST_PRICE is empty', async () => {
    const filePath = writeWorkbook(
      ['ITEM_NUM', 'ITEM_DESC', 'ListPrice', 'ITEM_COST'],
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

  it('prefers documented Price over NETPR / LIST_PRICE when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'NETPR', 'Net Price', 'LIST_PRICE', 'ListPrice'],
      [['Canonical', 10, 99, 88, 77, 66]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
