import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-jde-gp-'));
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

describe('parseProductCatalog JD Edwards and Dynamics GP headers', () => {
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

  it('maps JD Edwards F4106 BPUPRC / F4101 IMDSC1 instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      ['IMITM', 'IMLITM', 'IMDSC1', 'IMDSC2', 'COUNCS', 'BPUPRC', 'BPCRCD'],
      [[1001, 'MUG-TRAVEL', 'Travel Mug', 'Insulated travel mug 16 oz', 8.5, 24.99, 'USD']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.description, 'Insulated travel mug 16 oz');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 8.5);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
    assert.equal(products[0]?.id, '');
  });

  it('maps JD Edwards Data Browser Amount - Price per Unit heading', async () => {
    const filePath = writeWorkbook(
      ['2nd Item Number', 'IMDSC1', 'Amount - Price per Unit', 'Currency Code'],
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

  it('maps Dynamics GP IV00101 LISTPRCE / ITEMDESC instead of Unnamed Product at $0', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-gp-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'iv00101.csv');
    fs.writeFileSync(
      filePath,
      'ITEMNMBR,ITEMDESC,CURRCOST,STNDCOST,LISTPRCE\n' +
        'CBL-USB-C-2M,USB-C Cable 2 m,4.2,5.1,12.99\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable 2 m');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 4.2);
    assert.notEqual(products[0]?.price, 5.1);
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
    assert.equal(products[0]?.id, '');
  });

  it('maps GP SmartList Item Description when LISTPRCE is present', async () => {
    const filePath = writeWorkbook(
      ['Item Number', 'Item Description', 'Current Cost', 'LISTPRCE'],
      [['CONSULT-HR', 'Consulting Hour', 80, 150]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Consulting Hour');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 150);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 80);
  });

  it('prefers documented Price over BPUPRC / LISTPRCE when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'BPUPRC', 'Amount - Price per Unit', 'LISTPRCE'],
      [['Canonical', 10, 99, 88, 77]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
