import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-etsy-odoo-'));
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

describe('parseProductCatalog Etsy / Odoo headers', () => {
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

  it('maps Etsy TITLE + PRICE instead of Unnamed Product at $0', async () => {
    const filePath = writeWorkbook(
      [
        'TITLE',
        'DESCRIPTION',
        'PRICE',
        'CURRENCY_CODE',
        'QUANTITY',
        'TAGS',
        'MATERIALS',
        'IMAGE1',
        'SKU',
      ],
      [
        [
          'Travel Mug',
          'Insulated 16 oz mug',
          24.99,
          'USD',
          12,
          'mug,travel',
          'stainless steel',
          'https://cdn.example/mug.png',
          'MUG-TRAVEL',
        ],
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 12);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.description, 'Insulated 16 oz mug');
    assert.equal(products[0]?.image_url, 'https://cdn.example/mug.png');
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
  });

  it('maps Etsy listings CSV download (Shop Manager Download Data)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-etsy-csv-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'EtsyListingsDownload.csv');
    fs.writeFileSync(
      filePath,
      'TITLE,DESCRIPTION,PRICE,CURRENCY_CODE,QUANTITY,IMAGE1,SKU\n' +
        'USB-C Cable 2 m,Braided cable,12.99,USD,40,https://cdn.example/cable.png,CBL-USB-C-2M\n'
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'USB-C Cable 2 m');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 12.99);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.currency, 'usd');
    assert.equal(products[0]?.sku, 'CBL-USB-C-2M');
    assert.equal(products[0]?.image_url, 'https://cdn.example/cable.png');
  });

  it('maps Odoo list_price instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      ['id', 'name', 'default_code', 'list_price', 'standard_price'],
      [['product_template_mug', 'Consulting Hour', 'CONSULT-HR', 150, 80]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Consulting Hour');
    assert.equal(products[0]?.price, 150);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 80);
    assert.equal(products[0]?.sku, 'CONSULT-HR');
  });

  it('prefers documented Price over PRICE / list_price when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'PRICE', 'list_price'],
      [['Canonical', 10, 99, 50]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
