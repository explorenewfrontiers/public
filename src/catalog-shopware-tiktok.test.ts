import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-shopware-tiktok-'));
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

describe('parseProductCatalog Shopware and TikTok Shop headers', () => {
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

  it('maps TikTok Shop Retail Price instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      ['Product Name', 'Product Description', 'Retail Price', 'Seller SKU', 'Main Product Image'],
      [
        [
          'Travel Mug',
          'Insulated 16 oz mug',
          24.99,
          'MUG-TRAVEL',
          'https://cdn.example/mug.png',
        ],
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.description, 'Insulated 16 oz mug');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
    assert.equal(products[0]?.image_url, 'https://cdn.example/mug.png');
  });

  it('maps TikTok Shop cross-border Retail Price (Local Currency)', async () => {
    const filePath = writeWorkbook(
      ['Product Name', 'Retail Price (Local Currency)', 'Seller SKU'],
      [['USB-C Cable 2 m', 12.99, 'CBL-USB-C-2M']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable 2 m');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
  });

  it('maps Shopware 6 price.DEFAULT.gross and translations.DEFAULT.name', async () => {
    const filePath = writeWorkbook(
      [
        'id',
        'productNumber',
        'translations.DEFAULT.name',
        'translations.DEFAULT.description',
        'price.DEFAULT.net',
        'price.DEFAULT.gross',
        'stock',
      ],
      [
        [
          '018f3c2a0b1c70d3b6e4f5a60718293a',
          'SW-MUG-1',
          'Ceramic Mug',
          'Classic mug',
          16.81,
          20,
          12,
        ],
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Ceramic Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.description, 'Classic mug');
    assert.equal(products[0]?.price, 20);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.sku, 'SW-MUG-1');
  });

  it('maps Shopware 6 price.EUR.gross and locale-coded name', async () => {
    const filePath = writeWorkbook(
      ['productNumber', 'translations.de-DE.name', 'price.EUR.gross'],
      [['SW-TEE-1', 'T-Shirt', 29.99]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'T-Shirt');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 29.99);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.currency, 'eur');
    assert.equal(products[0]?.sku, 'SW-TEE-1');
  });

  it('maps semicolon-delimited Shopware import/export CSV', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-shopware-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'products.csv');
    fs.writeFileSync(
      filePath,
      'id;productNumber;translations.DEFAULT.name;price.DEFAULT.net;price.DEFAULT.gross;stock\n' +
        '018f3c2a0b1c70d3b6e4f5a60718293a;SW-CBL-1;USB-C Cable;10.08;12;40\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 12);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.sku, 'SW-CBL-1');
  });

  it('still reads comma-delimited Name/Price CSV', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-comma-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'catalog.csv');
    fs.writeFileSync(filePath, 'Name,Price,Currency,SKU\nMug,12.5,usd,MUG-1\n');

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Mug');
    assert.equal(products[0]?.price, 12.5);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.sku, 'MUG-1');
  });

  it('prefers documented Price over Retail Price when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'Retail Price'],
      [['Canonical', 10, 99]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
