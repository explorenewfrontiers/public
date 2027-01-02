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
      // JD Edwards: 2nd item number is the catalog/part number; IMITM is the
      // short numeric key and must not be used as a Stripe product ID.
      'IMLITM',
      '2nd Item Number',
      'IMAITM',
      '3rd Item Number',
      'IMITM',
      // Dynamics GP IV00101 item number.
      'ITEMNMBR',
    ]) || '') as string;

    const documentedPrice = firstPresent(row, ['Price', 'price']);
    const jdePrice = firstPresent(row, [
      'BPUPRC',
      'Amount - Price per Unit',
      'UPRC',
    ]);
    const gpPrice = firstPresent(row, ['LISTPRCE']);
    // Do not use JDE COUNCS / UNCS (item cost) or GP CURRCOST / STNDCOST —
    // those are inventory cost, not selling price.
    const rawPrice = documentedPrice ?? jdePrice ?? gpPrice ?? '0';

    return {
      // Never treat JDE IMITM / GP ITEMNMBR as a Stripe product ID —
      // retrieve() would 404 and the create-on-error path would duplicate.
      id: (firstPresent(row, ['ID', 'id']) || '') as string,
      // JDE F4101 exports IMDSC1 (no Name). GP IV00101 / SmartList exports
      // ITEMDESC or Item Description (no Name). Prefer documented Name.
      name: (firstPresent(row, [
        'Name',
        'name',
        'IMDSC1',
        'ITEMDESC',
        'Item Description',
        'ITMSHNAM',
        'IMDSC2',
      ]) || 'Unnamed Product') as string,
      description: (firstPresent(row, [
        'Description',
        'description',
        'IMDSC2',
      ]) || '') as string,
      price: parseMajorPrice(rawPrice),
      currency: String(
        firstPresent(row, [
          'Currency',
          'currency',
          'BPCRCD',
          'CRCD',
          'Currency Code',
        ]) || 'usd'
      ).toLowerCase(),
      image_url: (firstPresent(row, ['Image URL', 'image_url']) || '') as string,
      category,
      sku,
      metadata: {
        category: String(category),
        sku: String(sku),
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
