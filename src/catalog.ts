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

/** Akeneo PIM: price-USD, price-EUR, or scopable price-ecommerce-USD */
const AKENEO_PRICE = /^price-(?:[a-z][a-z0-9_]*-)?([A-Z]{3})$/;
/** Akeneo PIM: name-en_US, name-fr_FR, or scopable name-en_US-ecommerce */
const AKENEO_NAME = /^name-([a-z]{2}_[A-Z]{2})(?:-[a-z][a-z0-9_]*)?$/;
const AKENEO_DESCRIPTION = /^description-([a-z]{2}_[A-Z]{2})(?:-[a-z][a-z0-9_]*)?$/;

function akeneoLocalized(
  row: Record<string, unknown>,
  pattern: RegExp
): unknown {
  const matches: { value: unknown; locale: string }[] = [];
  for (const key of Object.keys(row)) {
    const match = key.match(pattern);
    if (match && isPresent(row[key])) {
      matches.push({ value: row[key], locale: match[1] });
    }
  }
  if (matches.length === 0) {
    return undefined;
  }
  const enUs = matches.find((entry) => entry.locale === 'en_US');
  const enGb = matches.find((entry) => entry.locale === 'en_GB');
  return (enUs ?? enGb ?? matches[0]).value;
}

function akeneoPrice(
  row: Record<string, unknown>,
  preferredCurrency?: string
): { amount: unknown; currency: string } | undefined {
  const found: { amount: unknown; currency: string }[] = [];
  for (const key of Object.keys(row)) {
    const match = key.match(AKENEO_PRICE);
    if (match && isPresent(row[key])) {
      found.push({ amount: row[key], currency: match[1].toLowerCase() });
    }
  }
  if (found.length === 0) {
    return undefined;
  }
  const preferred = preferredCurrency?.toLowerCase();
  if (preferred) {
    const match = found.find((entry) => entry.currency === preferred);
    if (match) {
      return match;
    }
  }
  return found.find((entry) => entry.currency === 'usd') ?? found[0];
}

export async function parseProductCatalog(filePath: string): Promise<ProductRow[]> {
  const workbook = readCatalogWorkbook(filePath);
  const sheetName = workbook.SheetNames[0];
  const worksheet = workbook.Sheets[sheetName];
  const data = XLSX.utils.sheet_to_json(worksheet) as Record<string, unknown>[];

  return data.map((row) => {
    const category = (firstPresent(row, ['Category', 'category', 'categories', 'MMITGR']) ||
      '') as string;
    const sku = (firstPresent(row, [
      'SKU',
      'sku',
      'MMITNO',
      'ITNO',
    ]) || '') as string;

    const documentedPrice = firstPresent(row, ['Price', 'price']);
    const documentedCurrency = firstPresent(row, ['Currency', 'currency']);
    const inforPrice = firstPresent(row, ['MMSAPR', 'OPSAPR', 'SAPR']);
    // Do not use Infor MMPUPR / PUPR (purchase price) or Akeneo cost-* —
    // those are cost, not selling price.
    const akeneo = isPresent(documentedPrice)
      ? undefined
      : akeneoPrice(row, isPresent(documentedCurrency) ? String(documentedCurrency) : undefined);
    const rawPrice = documentedPrice ?? akeneo?.amount ?? inforPrice ?? '0';

    const inforCurrency = firstPresent(row, ['MMCUCD', 'CUCD']);
    const currencyRaw =
      documentedCurrency ?? akeneo?.currency ?? inforCurrency ?? 'usd';

    return {
      // Never treat Akeneo sku / Infor MMITNO as a Stripe product ID —
      // retrieve() would 404 and the create-on-error path would duplicate.
      id: (firstPresent(row, ['ID', 'id']) || '') as string,
      // Akeneo PIM exports localizable name-en_US (often no Name).
      // Infor M3 MITMAS exports MMITDS (no Name). Prefer documented Name.
      name: (firstPresent(row, ['Name', 'name']) ??
        akeneoLocalized(row, AKENEO_NAME) ??
        firstPresent(row, ['MMITDS', 'ITDS', 'MMFUDS']) ??
        'Unnamed Product') as string,
      description: (firstPresent(row, ['Description', 'description']) ??
        akeneoLocalized(row, AKENEO_DESCRIPTION) ??
        firstPresent(row, ['MMFUDS']) ??
        '') as string,
      price: parseMajorPrice(rawPrice),
      currency: String(currencyRaw).toLowerCase(),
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
