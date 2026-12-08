import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import XLSX from 'xlsx';
import { parseProductCatalog } from './catalog.js';

const tmpDirs: string[] = [];

function writeWorkbook(headers: string[], rows: unknown[][]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-woo-qb-'));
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

describe('parseProductCatalog WooCommerce / QuickBooks headers', () => {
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

  it('maps WooCommerce Regular price instead of creating a $0 product', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Regular price', 'SKU'],
      [['Travel Mug', 24.99, 'MUG-TRAVEL']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Travel Mug');
    assert.equal(products[0]?.price, 24.99);
    assert.notEqual(products[0]?.price, 0);
    assert.equal(products[0]?.sku, 'MUG-TRAVEL');
  });

  it('uses WooCommerce Sale price over Regular price when both are present', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Regular price', 'Sale price'],
      [['Sticker Pack', 12, 7.5]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Sticker Pack');
    assert.equal(products[0]?.price, 7.5);
  });

  it('maps QuickBooks Product/Service Name + Sales Price', async () => {
    const filePath = writeWorkbook(
      ['Product/Service Name', 'Sales Price', 'SKU'],
      [['Consulting Hour', 150, 'CONSULT-HR']]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Consulting Hour');
    assert.equal(products[0]?.price, 150);
    assert.notEqual(products[0]?.name, 'Unnamed Product');
    assert.equal(products[0]?.sku, 'CONSULT-HR');
  });

  it('prefers documented Price over Regular price / Sales Price when both exist', async () => {
    const filePath = writeWorkbook(
      ['Name', 'Price', 'Regular price', 'Sales Price'],
      [['Canonical', 10, 99, 50]]
    );

    const products = await parseProductCatalog(filePath);
    assert.equal(products.length, 1);
    assert.equal(products[0]?.name, 'Canonical');
    assert.equal(products[0]?.price, 10);
  });
});
