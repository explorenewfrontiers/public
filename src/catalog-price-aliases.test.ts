import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-price-aliases-'));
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

describe('parseProductCatalog price/name aliases', () => {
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

  it('uses List Price instead of defaulting a named row to $0', async () => {
    const filePath = writeWorkbook(
      ['Name', 'List Price', 'Currency'],
      [['Travel Mug', 24.99, 'usd']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
  });

  it('maps Shopify Title / Variant Price instead of Unnamed Product at $0', async () => {
    const filePath = writeWorkbook(
      ['Title', 'Variant Price', 'Image Src'],
      [['Sticker Pack', 9.99, 'https://cdn.example/sticker.png']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Sticker Pack');
    assert.equal(products[0]?.price, 9.99);
    assert.equal(products[0]?.image_url, 'https://cdn.example/sticker.png');
  });

  it('maps Item Name + List Price from accounting exports', async () => {
    const filePath = writeWorkbook(
      ['Item Name', 'List Price', 'Currency'],
      [['Notebook', 18, 'usd']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Notebook');
    assert.equal(products[0]?.price, 18);
  });

  it('prefers Name/Price over Title/List Price when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Title', 'Price', 'List Price'],
      [['Canonical', 'Alias', 10, 99]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
