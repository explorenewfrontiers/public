import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-prestashop-ebay-zoho-'));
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

describe('parseProductCatalog PrestaShop / eBay / Zoho headers', () => {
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

  it('maps PrestaShop Name * + Price tax excluded instead of Unnamed Product at $0', async () => {
    const filePath = writeWorkbook(
      [
        'Product ID',
        'Active (0/1)',
        'Name *',
        'Categories (x,y,z...)',
        'Price tax excluded',
        'Wholesale price',
        'Reference #',
        'Image URLs (x,y,z...)',
      ],
      [
        [
          1,
          1,
          'Travel Mug',
          'Drinkware',
          24.99,
          8.5,
          'MUG-TRAVEL',
          'https://cdn.example/mug.png,https://cdn.example/mug-2.png',
        ],
      ]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 8.5);
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
    assert.equal(products[0]?.image_url, 'https://cdn.example/mug.png');
  });

  it('prefers PrestaShop Price tax included over Price tax excluded', async () => {
    const filePath = writeWorkbook(
      ['Name *', 'Price tax excluded', 'Price tax included'],
      [['Ceramic Bowl', 20, 24]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Ceramic Bowl');
    assert.equal(products[0]?.price, 24);
  });

  it('maps eBay *Title + *StartPrice instead of Unnamed Product at $0', async () => {
    const filePath = writeWorkbook(
      ['*Action', '*Title', '*StartPrice', 'BuyItNowPrice', 'PicURL', 'CustomLabel'],
      [['Add', 'USB-C Cable 2 m', 12.99, '', 'https://cdn.example/cable.png', 'CBL-USB-C-2M']]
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

  it('prefers eBay BuyItNowPrice over auction *StartPrice', async () => {
    const filePath = writeWorkbook(
      ['*Title', '*StartPrice', 'BuyItNowPrice'],
      [['Vintage Camera', 0.99, 49.99]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Vintage Camera');
    assert.equal(products[0]?.price, 49.99);
    assert.notEqual(products[0]?.price, 0.99);
  });

  it('maps Zoho Rate / Selling Price and ignores Purchase Rate', async () => {
    const filePath = writeWorkbook(
      ['Item Name', 'SKU', 'Rate', 'Purchase Rate', 'Selling Price'],
      [['Consulting Hour', 'CONSULT-HR', 150, 80, '']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    // Item Name is covered by open PR #100; Rate must still prevent $0.
    assert.equal(products[0]?.price, 150);
    assert.notEqual(products[0]?.price, 0);
    assert.notEqual(products[0]?.price, 80);
    assert.equal(products[0]?.sku, 'CONSULT-HR');
  });

  it('prefers documented Price over PrestaShop / eBay / Zoho aliases when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'Price tax excluded', '*StartPrice', 'Rate'],
      [['Canonical', 10, 99, 50, 75]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
