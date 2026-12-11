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

function firstPresent(row: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const value = row[key];
    if (value !== undefined && value !== null && value !== '') {
      return value;
    }
  }
  return undefined;
}

function firstImageUrl(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return '';
  }
  // PrestaShop "Image URLs (x,y,z...)" is a comma/semicolon-separated list.
  return String(value).split(/[;,]/)[0]?.trim() || '';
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
      'Reference #',
      'CustomLabel',
    ]) || '') as string;

    return {
      id: (firstPresent(row, ['ID', 'id']) || '') as string,
      // PrestaShop product CSVs use "Name *". eBay File Exchange templates use
      // "*Title". Missing those aliases created "Unnamed Product" rows.
      name: (firstPresent(row, ['Name', 'name', 'Name *', '*Title']) ||
        'Unnamed Product') as string,
      description: (firstPresent(row, ['Description', 'description']) || '') as string,
      // PrestaShop sample CSVs use "Price tax excluded" / "Price tax included"
      // (not Price). eBay File Exchange uses *StartPrice / BuyItNowPrice. Zoho
      // Inventory/Books item exports use Rate / Selling Price. Missing those
      // aliases synced the catalog at $0, so the storefront sold items for free.
      // Prefer documented Price when it is also present. Do not use wholesale
      // or purchase-cost columns.
      price: parseFloat(
        (firstPresent(row, [
          'Price',
          'price',
          'Price tax included',
          'Price tax excluded',
          'BuyItNowPrice',
          '*StartPrice',
          'StartPrice',
          'Selling Price',
          'Rate',
        ]) || '0') as string
      ),
      currency: (
        (firstPresent(row, ['Currency', 'currency']) || 'usd') as string
      ).toLowerCase(),
      image_url: firstImageUrl(
        firstPresent(row, ['Image URL', 'image_url', 'Image URLs (x,y,z...)', 'PicURL'])
      ),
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
