import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-akeneo-infor-'));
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

describe('parseProductCatalog Akeneo PIM and Infor M3 headers', () => {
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

  it('maps Akeneo price-USD / name-en_US instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      ['sku', 'categories', 'enabled', 'family', 'name-en_US', 'cost-USD', 'price-EUR', 'price-USD'],
      [['MUG-TRAVEL', 'mugs', 1, 'mugs', 'Travel Mug', 8.5, 19.99, 24.99]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 8.5);
    assert.notEqual(products[0]?.price, 19.99);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
    assert.equal(products[0]?.id, '');
  });

  it('maps Akeneo semicolon CSV with name-fr_FR and price-EUR', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-akeneo-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'products.csv');
    fs.writeFileSync(
      filePath,
      'sku;enabled;family;name-fr_FR;description-fr_FR-ecommerce;price-EUR\n' +
        'CBL-USB-C-2M;1;cables;Câble USB-C 2 m;Câble tressé;12.99\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Câble USB-C 2 m');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.description, 'Câble tressé');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.currency, 'eur');
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
  });

  it('maps Akeneo scopable price-ecommerce-USD and prefers en_US over other locales', async () => {
    const filePath = writeWorkbook(
      ['sku', 'name-fr_FR', 'name-en_US-ecommerce', 'price-print-EUR', 'price-ecommerce-USD'],
      [['SW-MUG-1', 'Mug céramique', 'Ceramic Mug', 18, 20]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.notEqual(products[0]?.name, 'Mug céramique');
    assert.equal(products[0]?.price, 20);
    assert.notEqual(products[0]?.price, 18);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.sku, 'SW-MUG-1');
  });

  it('maps Infor M3 MITMAS MMSAPR instead of Unnamed Product at $0', async () => {
    const filePath = writeWorkbook(
      ['MMCONO', 'MMITNO', 'MMITDS', 'MMFUDS', 'MMPUPR', 'MMSAPR', 'MMCUCD'],
      [[100, 'CBL-USB-C-2M', 'USB-C Cable 2 m', 'Braided USB-C cable 2 metres', 4.2, 12.99, 'USD']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable 2 m');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.description, 'Braided USB-C cable 2 metres');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 4.2);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
    assert.equal(products[0]?.id, '');
  });

  it('maps Infor M3 OPSAPR / ITDS when MMSAPR is empty', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-infor-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'ois034.csv');
    fs.writeFileSync(
      filePath,
      'ITNO,ITDS,PUPR,OPSAPR,CUCD\nCONSULT-HR,Consulting Hour,80,150,EUR\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Consulting Hour');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 150);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 80);
    assert.equal(products[0]?.sku, 'CONSULT-HR');
    assert.equal(products[0]?.currency, 'eur');
  });

  it('prefers documented Price over price-USD / MMSAPR when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'price-USD', 'price-EUR', 'MMSAPR', 'OPSAPR'],
      [['Canonical', 10, 99, 88, 77, 66]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
