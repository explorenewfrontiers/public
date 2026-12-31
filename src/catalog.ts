import XLSX from 'xlsx';
import Stripe from 'stripe';
import fs from 'fs';
import path from 'path';

export interface ProductRow {
  id?: string;
  name: string;
  description?: string;
  price: number;
  currency?: string;
  image_url?: string;
  category?: string;
  sku?: string;
  metadata?: Record<string, string>;
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

function firstPresent(row: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const value = row[key];
    if (isPresent(value)) {
      return value;
    }
  }
  return undefined;
}

function parseMajorPrice(raw: unknown): number {
  const parsed = parseFloat(raw as string);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * SAP condition/material prices are stored per PEINH (price unit).
 * NETPR=250 with PEINH=100 means 2.50 per piece, not 250.
 */
function sapPriceUnit(row: Record<string, unknown>): number {
  const raw = firstPresent(row, ['PEINH', 'Price Unit', 'PriceUnit']);
  if (!isPresent(raw)) {
    return 1;
  }
  const unit = parseFloat(raw as string);
  return Number.isFinite(unit) && unit > 0 ? unit : 1;
}

export async function parseProductCatalog(filePath: string): Promise<ProductRow[]> {
  const workbook = XLSX.readFile(filePath);
  const sheetName = workbook.SheetNames[0];
  const worksheet = workbook.Sheets[sheetName];
  const data = XLSX.utils.sheet_to_json(worksheet) as Record<string, unknown>[];

  return data.map((row) => {
    const category = (firstPresent(row, ['Category', 'category']) || '') as string;
    const sku = (firstPresent(row, [
      'SKU',
      'sku',
      'MATNR',
      'Material Number',
      'Material',
      'ITEM_NUMBER',
      'ITEM_NUM',
    ]) || '') as string;

    const documentedPrice = firstPresent(row, ['Price', 'price']);
    const sapPrice = firstPresent(row, [
      'NETPR',
      'Net Price',
      'NetPrice',
      'Net price',
      'KBETR',
    ]);
    const oraclePrice = firstPresent(row, ['LIST_PRICE', 'ListPrice']);
    // Do not use SAP costing STPRS/VERPR or Oracle ITEM_COST — those are
    // inventory/cost, not selling price.
    const rawPrice = documentedPrice ?? sapPrice ?? oraclePrice ?? '0';
    let price = parseMajorPrice(rawPrice);
    if (!isPresent(documentedPrice) && isPresent(sapPrice)) {
      price = price / sapPriceUnit(row);
    }

    return {
      // Never treat SAP MATNR / Oracle ITEM_NUMBER as a Stripe product ID —
      // retrieve() would 404 and the create-on-error path would duplicate.
      id: (firstPresent(row, ['ID', 'id']) || '') as string,
      // SAP GUI/SE16 exports use MAKTX (no Name). Oracle EBS price lists use
      // ITEM_DESCRIPTION (no Name). Prefer documented Name when present.
      name: (firstPresent(row, [
        'Name',
        'name',
        'MAKTX',
        'Material Description',
        'Material description',
        'ITEM_DESCRIPTION',
        'ITEM_DESC',
      ]) || 'Unnamed Product') as string,
      description: (firstPresent(row, ['Description', 'description']) || '') as string,
      price,
      currency: (
        (firstPresent(row, [
          'Currency',
          'currency',
          'WAERS',
          'CURRENCY_CODE',
        ]) || 'usd') as string
      ).toLowerCase(),
      image_url: (firstPresent(row, ['Image URL', 'image_url']) || '') as string,
      category,
      sku,
      metadata: {
        category,
        sku,
      },
    };
  });
}

export async function syncProductsToStripe(
  products: ProductRow[],
  stripe: Stripe
): Promise<{ created: Stripe.Product[]; updated: Stripe.Product[] }> {
  const created: Stripe.Product[] = [];
  const updated: Stripe.Product[] = [];

  for (const product of products) {
    try {
      let stripeProduct: Stripe.Product;

      // Try to find existing product by ID or name
      if (product.id) {
        try {
          stripeProduct = await stripe.products.retrieve(product.id);
          // Update existing product
          stripeProduct = await stripe.products.update(product.id, {
            name: product.name,
            description: product.description || undefined,
            images: product.image_url ? [product.image_url] : undefined,
            metadata: product.metadata,
          });
          updated.push(stripeProduct);
          console.log(`Updated product: ${product.name}`);
        } catch (error) {
          // Product doesn't exist, create new one
          throw error;
        }
      } else {
        // Create new product
        stripeProduct = await stripe.products.create({
          name: product.name,
          description: product.description || undefined,
          images: product.image_url ? [product.image_url] : undefined,
          metadata: product.metadata,
        });
        created.push(stripeProduct);

        // Create a price for this product
        await stripe.prices.create({
          product: stripeProduct.id,
          unit_amount: Math.round(product.price * 100), // Convert to cents
          currency: product.currency || 'usd',
          metadata: {
            sku: product.sku || '',
          },
        });

        console.log(`Created product: ${product.name}`);
      }
    } catch (error) {
      console.error(`Error processing product ${product.name}:`, error);
      // Create new product if update failed
      const stripeProduct = await stripe.products.create({
        name: product.name,
        description: product.description || undefined,
        images: product.image_url ? [product.image_url] : undefined,
        metadata: product.metadata,
      });
      created.push(stripeProduct);

      // Create a price for this product
      await stripe.prices.create({
        product: stripeProduct.id,
        unit_amount: Math.round(product.price * 100),
        currency: product.currency || 'usd',
        metadata: {
          sku: product.sku || '',
        },
      });
    }
  }

  return { created, updated };
}

export async function getStripeProducts(stripe: Stripe, limit = 100): Promise<Stripe.Product[]> {
  const products = await stripe.products.list({ limit, active: true });
  return products.data;
}

export async function getProductWithPrices(
  stripe: Stripe,
  productId: string
): Promise<{ product: Stripe.Product; prices: Stripe.Price[] }> {
  const product = await stripe.products.retrieve(productId);
  const prices = await stripe.prices.list({ product: productId, active: true });

  return {
    product,
    prices: prices.data,
  };
}
