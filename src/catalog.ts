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

function detectCsvFieldSeparator(headerLine: string): string {
  const comma = (headerLine.match(/,/g) || []).length;
  const semicolon = (headerLine.match(/;/g) || []).length;
  const tab = (headerLine.match(/\t/g) || []).length;
  if (semicolon > comma && semicolon >= tab) {
    return ';';
  }
  if (tab > comma && tab >= semicolon) {
    return '\t';
  }
  return ',';
}

function readCatalogWorkbook(filePath: string): XLSX.WorkBook {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.csv' || ext === '.tsv' || ext === '.txt') {
    let text = fs.readFileSync(filePath, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
    }
    const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
    const FS = ext === '.tsv' ? '\t' : detectCsvFieldSeparator(firstLine);
    return XLSX.read(text, { type: 'string', FS });
  }
  return XLSX.readFile(filePath);
}

function firstMatchingKey(
  row: Record<string, unknown>,
  pattern: RegExp
): { value: unknown; match: RegExpMatchArray } | undefined {
  for (const key of Object.keys(row)) {
    const match = key.match(pattern);
    if (match && isPresent(row[key])) {
      return { value: row[key], match };
    }
  }
  return undefined;
}

export async function parseProductCatalog(filePath: string): Promise<ProductRow[]> {
  const workbook = readCatalogWorkbook(filePath);
  const sheetName = workbook.SheetNames[0];
  const worksheet = workbook.Sheets[sheetName];
  const data = XLSX.utils.sheet_to_json(worksheet) as Record<string, unknown>[];

  return data.map((row) => {
    const category = (firstPresent(row, ['Category', 'category']) || '') as string;
    const sku = (firstPresent(row, [
      'SKU',
      'sku',
      'Seller SKU',
      'productNumber',
      'product_number',
    ]) || '') as string;

    const shopwareName =
      firstPresent(row, ['translations.DEFAULT.name']) ??
      firstMatchingKey(row, /^translations\.[A-Za-z]{2}-[A-Za-z]{2}\.name$/i)?.value;
    const shopwareDescription =
      firstPresent(row, ['translations.DEFAULT.description']) ??
      firstMatchingKey(row, /^translations\.[A-Za-z]{2}-[A-Za-z]{2}\.description$/i)
        ?.value;
    const shopwareGross = firstMatchingKey(row, /^price\.([A-Za-z]{3})\.gross$/i);
    const shopwareNet = firstMatchingKey(row, /^price\.([A-Za-z]{3})\.net$/i);

    // TikTok Shop bulk listing uses Retail Price (not Price). Shopware 6
    // import/export uses price.DEFAULT.gross / price.EUR.gross. Missing those
    // aliases synced named rows at $0, so the storefront sold them for free.
    // Prefer documented Price when it is also present.
    const priceRaw = firstPresent(row, [
      'Price',
      'price',
      'Retail Price',
      'Retail Price (Local Currency)',
      'price.DEFAULT.gross',
      'price_gross',
      'price.DEFAULT.net',
      'price_net',
    ]);
    const shopwarePrice = shopwareGross ?? shopwareNet;
    const currencyRaw =
      firstPresent(row, ['Currency', 'currency']) ??
      (priceRaw === undefined ? shopwarePrice?.match[1] : undefined) ??
      'usd';

    return {
      id: (firstPresent(row, ['ID', 'id']) || '') as string,
      name: (firstPresent(row, ['Name', 'name', 'Product Name']) ||
        shopwareName ||
        'Unnamed Product') as string,
      description: (firstPresent(row, [
        'Description',
        'description',
        'Product Description',
      ]) ||
        shopwareDescription ||
        '') as string,
      price: parseFloat((priceRaw ?? shopwarePrice?.value ?? '0') as string),
      currency: String(currencyRaw).toLowerCase(),
      image_url: (firstPresent(row, [
        'Image URL',
        'image_url',
        'Main Product Image',
      ]) || '') as string,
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
