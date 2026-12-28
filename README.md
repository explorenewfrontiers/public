# Stripe MCP Server

A Model Context Protocol (MCP) server for Stripe that uses HTTP transport. This server exposes Stripe API operations as tools that can be called by Claude Code and other MCP clients.

This repository also contains a separate Stripe Connect sample under [`stripe-connect-sample/`](./stripe-connect-sample). The MCP server and the Connect sample are independent apps with different env vars, ports, and Stripe clients.

## Architecture

Two Node processes share catalog helpers in `src/catalog.ts`:

| Process | Entry | Default port | Role |
|---|---|---|---|
| MCP server | `src/index.ts` | `PORT` (8000) | JSON-RPC 2.0 over raw Node `http`. POST only. |
| Product website | `src/web-server.ts` | `WEB_PORT` (3000) | Express app: static `public/` + catalog/checkout APIs |

```
MCP client  --POST JSON-RPC-->  :8000  src/index.ts     --> Stripe API
Browser     --HTTP------------>  :3000  src/web-server.ts --> Stripe API
```

JSON-RPC methods this server implements: `initialize`, `list_tools`, `call_tool`. Those are **not** the MCP spec names (`tools/list`, `tools/call`). Spec-compliant clients that send `tools/list` or `tools/call` receive `-32601 Method not found`.

Tool `inputSchema.required` is advertised in `list_tools` but **not enforced** in `handleToolCall`. Missing required arguments are passed through to Stripe (often as `undefined`).

`create_payment_intent` and `get_payment_intent` return the raw Stripe object. `call_tool` wraps it as `{ type: "text", text: JSON.stringify(result) }`, so `client_secret` (and other secret fields) are sent to the MCP client and any transcript logger.

`getStripeClient` constructs `new Stripe(key, { apiVersion: '2024-11-20', stripeAccount })` with the options object typed as `any`. `package-lock.json` pins `stripe@15.12.0` (generated for `2024-04-10`). If Stripe rejects `Stripe-Version: 2024-11-20`, every tool call fails before a resource is reached. The website process does **not** pin an API version.

Both processes call `listen(port)` with no host, so they bind all interfaces (`0.0.0.0`), not loopback.

## Features

- **Customer Management**: List, get, and create customers
- **Charges**: List and retrieve charge details
- **Payment Intents**: Create and retrieve payment intents
- **Invoices**: List and retrieve invoices
- **Products**: List, get (with prices), and sync from Excel
- **HTTP Transport**: JSON-RPC 2.0 over HTTP POST
- **Full Type Safety**: Written in TypeScript

## Installation

```bash
npm install
```

## Configuration

Copy `.env.example` and export the variables into the process environment. Neither `src/index.ts` nor `src/web-server.ts` loads a `.env` file (no `dotenv`). `npm run dev` / `npm start` only see vars you export, pass on the command line, or inject with a runner.

```env
STRIPE_API_KEY=sk_test_your_api_key_here
STRIPE_PUBLISHABLE_KEY=pk_test_your_publishable_key_here
PORT=8000
WEB_PORT=3000
DOMAIN=http://localhost:3000
MCP_API_KEY=your_secure_api_key_here
```

`STRIPE_PUBLISHABLE_KEY` is listed for the catalog UI. The website process does not read it; see [Website APIs](#website-apis). `LOG_LEVEL` in `.env.example` is unused.

### Authentication

**Bearer Token Authentication (Optional)**

If you set `MCP_API_KEY` in your environment, the server will require Bearer token authentication. Clients must include an `Authorization` header:

```
Authorization: Bearer your_secure_api_key_here
```

If `MCP_API_KEY` is **unset** (`undefined`), authentication is disabled and the server accepts all requests.

Auth is enabled when `MCP_API_KEY !== undefined`, including an **empty string**. Docker Compose interpolates a missing `${MCP_API_KEY}` as `""` if you add that mapping without a host value — then `Authorization: Bearer ` (empty token) succeeds. The token is `authHeader.split(' ')[1]` only: extra spaces, `Bearer` with no token, or a non-`Bearer` scheme all fail.

Missing or non-Bearer `Authorization` headers return HTTP 401 with JSON-RPC error code `-32600`. Auth runs **before** the body is read, so that 401 payload has no JSON-RPC `id` (clients that correlate by `id` will not match it).

The server accepts **POST only**. Other methods return HTTP 405. The POST body is concatenated in memory with no size cap (`req.on('data')`).

There is no allowlist on `Stripe-Account`. Any `acct_...` on the header is passed into the Stripe client for that request.

### Multi-Account Support

For Stripe Connect accounts, you can specify a connected account using the `Stripe-Account` header:

```
Stripe-Account: acct_xxxxxxxxx
```

This routes all API calls on that request to the specified connected account.

**Example with curl** (tools are invoked via `call_tool`, not as top-level JSON-RPC methods):
```bash
curl -X POST http://localhost:8000 \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your_secure_api_key_here" \
  -H "Stripe-Account: acct_xxxxxxxxx" \
  -d '{"jsonrpc":"2.0","id":1,"method":"call_tool","params":{"name":"list_customers","arguments":{"limit":5}}}'
```

**Claude Code Configuration:**
```json
{
  "mcpServers": {
    "stripe": {
      "url": "http://localhost:8000",
      "headers": {
        "Authorization": "Bearer your_secure_api_key_here",
        "Stripe-Account": "acct_xxxxxxxxx"
      }
    }
  }
}
```

If the client speaks official MCP (`tools/list` / `tools/call`), it will not match this server until those method names are aliased in `src/index.ts`.

## Running the Server

### Development

MCP Server only:
```bash
npm run dev
```

Website only:
```bash
npm run dev:web
```

Both servers together:
```bash
npm run dev:both
```

`package.json` is `"type": "module"` and the `dev*` scripts are `ts-node src/...`. If ts-node rejects ESM imports, export env vars and run the compiled files instead (`npm run build` then `npm start` / `npm run start:web`).

Static files for the website are resolved from the process working directory (`express.static('public')`). Start the website from the repo root.

### Production

```bash
npm run build
npm start          # MCP Server on port 8000
npm run start:web  # Website on port 3000
npm run start:both # Both together
```

- **MCP Server** will listen on `http://localhost:8000` (configurable with PORT env var)
- **Website** will listen on `http://localhost:3000` (configurable with WEB_PORT env var)

`npm test` looks for `dist/**/*.test.js`. This branch does not ship those files.

## Usage with Claude Code

Add the server to Claude Code using:

Local HTTP (this server does not terminate TLS):

```bash
claude mcp add --transport http stripe http://localhost:8000
```

If `MCP_API_KEY` is set, also configure the Bearer header in the client (see the JSON config above). The `https://localhost:8000` form only works if you put a TLS proxy in front of the process.

## Product Catalog & Website

### Syncing Products from Excel

Use the `sync_catalog` tool to import products from an Excel file:

```json
{
  "jsonrpc": "2.0",
  "method": "call_tool",
  "params": {
    "name": "sync_catalog",
    "arguments": {
      "file_path": "/path/to/CFT_Stripe_Product_Catalog_1.xlsx"
    }
  },
  "id": 1
}
```

The `file_path` is read from the MCP process filesystem (`XLSX.readFile(filePath)` with **no options**). Paths that exist only on the client machine will fail. A missing file throws `ENOENT` — `sync_catalog` returns `-32603`, not an empty catalog. `.xlsx` and `.csv` both go through that call. CSV uses SheetJS defaults (comma field separator, first row as headers). A **semicolon** Shopware 6 product CSV (`translations.DEFAULT.name;price.DEFAULT.gross;...`) is treated as one column — every row syncs as **Unnamed Product / `$0`**. Tab-delimited files miss the same way. There is no delimiter sniff.

**Excel file format** (`src/catalog.ts` reads `workbook.SheetNames[0]` only):

`XLSX.utils.sheet_to_json` treats **row 1 of that first sheet** as column keys. A title/banner row above the real headers (`Product Catalog Q4 2026` in A1, `Name`/`Price` on row 2) means the keys are the title text, not `Name`/`Price` — every data row then syncs as **Unnamed Product / `unit_amount: 0`**. A Notes/Cover/Instructions tab as the first sheet is the only sheet parsed; a later Products tab is ignored. `SheetNames[0]` includes **hidden** sheets — a hidden Cover/Instructions tab in position 1 is still the only sheet read. There is no header-row scan and no sheet-name filter. Open source-fix PR #85 would locate a Name/Price row across sheets; keep this warning until it merges.

Header lookup is **exact**. `parseProductCatalog` reads `row['Name'] || row['name']` (and the same pattern for `Price`/`price`, `Currency`/`currency`, `Description`/`description`, `Image URL`/`image_url`, `Category`/`category`, `SKU`/`sku`, `ID`/`id`). There is no trim, BOM strip, case fold, or alias. `XLSX.utils.sheet_to_json` keeps the first-row text as-is. Empty Title-Case cells (`''`) fall through via `||` to the lowercase column when both headers exist; a whitespace-only Title-Case cell (`'   '`) is truthy and **blocks** that fallthrough.

Common export headers that **do not match** (the cell is treated as missing):

| Export header | Treated as |
|---|---|
| `Product Name`, `Item Name`, `Item`, Shopify `Title`, TikTok `Product Name`, Katana `Product name`, Unleashed `Product Description`, ERPNext `Item Name` / `item_name` | no name → `"Unnamed Product"` |
| `Unit Price`, `List Price`, Shopify `Variant Price`, `Amount`, TikTok `Retail Price`, Cin7 `PriceTier1`, Unleashed `Default Sell Price`, Katana `Default sales price`, ERPNext `Standard Selling Rate` / `standard_rate` | no price → `$0` |
| `Product ID` (or mixed-case `Id`) | no ID → always create (duplicates on re-sync) |
| `Sku` (Excel auto-title), `sku_id` | no SKU → empty metadata |
| Shopify `Image Src`, `Image`, `URL` | no image |

Open source-fix PR #100 would accept `List Price` / `Item Name` / Shopify `Title` / `Variant Price` / `Image Src` after the documented keys. Until it merges, those exports still sync as Unnamed Product at `$0`. #70 (ALL-CAPS / padded / BOM headers) and #85 (title row / `Product Name` / `Unit Price`) are also still open.

**Platform catalog exports** (still miss on `main`; `parseProductCatalog` is exact `Name`/`name` + `Price`/`price` only). Cost columns (`standard_price`, `supply_price`, `PurchasesUnitPrice`, `Wholesale price`, `Purchase Rate`, `Purchase Price`, `Cost`, Cin7 `AverageCost` / `PurchaseTier1`, Unleashed `Default Purchase Price` / `Last Cost` / `Minimum Sell Price`, Katana `Default purchase price`, ERPNext `Valuation Rate` / `Last Purchase Rate`) also miss — they are never used as the selling price. Do not rename a cost column to `Price`.

| Platform | Typical headers | Result today | Open fix |
|---|---|---|---|
| WooCommerce Products → Export | `Regular price`, `Sale price` | `$0` (Name often matches) | #103 |
| QuickBooks Products and Services | `Product/Service Name`, `Sales Price` | Unnamed Product at `$0` | #103 |
| Xero Products & services | `ItemName`, `SalesUnitPrice`, `*ItemCode` | Unnamed Product at `$0` | #105 |
| Amazon listing template | `item_name`, `standard_price`, `item_sku`, `main_image_url` | Unnamed Product at `$0` | #105 |
| PrestaShop `products_import` | `Name *`, `Price tax excluded` / `Price tax included`, `Reference #` | Unnamed Product at `$0` | #107 |
| eBay File Exchange | `*Title`, `*StartPrice`, `BuyItNowPrice`, `CustomLabel`, `PicURL` | Unnamed Product at `$0` | #107 |
| Zoho Inventory / Books | `Rate`, `Selling Price` | named at `$0` if `Name` matched | #107 |
| Lightspeed X-Series (Vend) | `retail_price`, `Retail Price` | named at `$0` (`name` matches) | #109 |
| NetSuite item saved search | `Base Price`, `Online Price`, `Display Name` | `$0`; `Display Name` unused | #109 |
| Etsy Shop Manager download | `TITLE`, `PRICE`, `CURRENCY_CODE`, `IMAGE1` | Unnamed Product at `$0`. `PRICE` is not `Price`. #70 case-fold would map `PRICE` but not `TITLE`. | #111 |
| Odoo product export | `list_price` (not `standard_price` cost), `default_code` | named at `$0` if `name` matched | #111 |
| Salesforce Data Loader PricebookEntry | `UnitPrice` (no space), `ProductCode`, `CurrencyIsoCode`, `Product2.Name` | named at `$0` if `Name` matched. Distinct from `Unit Price` (#85) and `List Price` (#100). Salesforce `Id` is not `ID`/`id`, so it is **not** used as a Stripe retrieve key (always create). | #113 |
| Shopware 6 Admin → Settings → Import/Export (product profile) | `translations.DEFAULT.name`, `price.DEFAULT.gross` / `price.EUR.gross`, `productNumber`. Official CSV is **semicolon**-delimited. | Unnamed Product at `$0`. `price.DEFAULT.gross` is not `Price`. Semicolon CSV becomes one header column (no delimiter sniff). Distinct from Lightspeed `retail_price` (#109). | #116 |
| TikTok Shop Seller Center bulk listing | `Product Name`, `Retail Price` / `Retail Price (Local Currency)`, `Seller SKU` | Unnamed Product at `$0`. `Retail Price` is not `Price`; `Product Name` is not `Name` (same miss as #85). Distinct from Lightspeed `retail_price` (#109). | #116 |
| Cin7 Core (DEAR) Inventory list | `Name`, `ProductCode`, `PriceTier1` (default sell). `PriceTier2` is a higher tier, not the list price. | named at `$0` (`Name` matches). `PriceTier1` is not `Price`. Cost columns `AverageCost` / `PurchaseTier1` are also ignored. | #119 |
| Unleashed Products export | `Product Description` / `*Product Description`, `Product Code`, `Default Sell Price` (no `Name` column) | Unnamed Product at `$0`. `Default Sell Price` is not `Price`; `Product Description` is not `Name`. Cost columns `Default Purchase Price` / `Last Cost` / `Minimum Sell Price` are ignored. Distinct from Cin7 `PriceTier1`. | #119 |
| Katana MRP Products template | `Product name`, `Variant code / SKU` / `Variant code/SKU`, `Default sales price`, `Additional info`. Katana `ID` is not Stripe `ID`. | Unnamed Product at `$0`. `Default sales price` is not `Price`; `Product name` is not `Name`. Cost column `Default purchase price` is ignored. Katana `ID` is not used as a retrieve key. | #122 |
| ERPNext Item export | `Item Name` / `item_name`, `Item Code` / `item_code`, `Standard Selling Rate` / `standard_rate` | Unnamed Product at `$0` unless a `Name` column also exists. `Standard Selling Rate` is not `Price`. Cost columns `Valuation Rate` / `Last Purchase Rate` are ignored. Distinct from Odoo `list_price` (#111) and Amazon `standard_price` (#105). | #122 |

| Header (exact `Title` or `lower` only) | Behavior |
|---|---|
| `Name` / `name` | Required for a useful product. Missing names become `"Unnamed Product"` (including category-header rows). `NAME`, ` Name `, `\uFEFFName` (UTF-8 BOM on the first column of many CSV/Excel exports), and the aliases above **do not match**. A numeric Name cell `0` is falsy (`0 \|\| 'Unnamed Product'`); the text `"0"` is kept. A whitespace-only Name (`"   "`) is truthy and becomes the Stripe product name (three spaces), not `"Unnamed Product"`. Cells are not trimmed. HTML in the name is sent to Stripe unchanged. |
| `Price` / `price` | `parseFloat` then `Math.round(price * 100)` — always two-decimal cents. Blank/missing, or a header miss (`PRICE`, ` Price `, `Unit Price`, `List Price`, `Variant Price`, `Amount`), → `0` (free checkout). Leading symbol `$10.00` / `USD12.50` → `NaN` (abort). Trailing suffix `29.99USD` / `29.99$` → `29.99`. `1,299.00` and `1_234.50` → `$1.00`. `10k` → `$10` (not `$10,000`). Date-formatted cells (`10/15`) → Excel serial ~`$46k`. Excel boolean `FALSE` is falsy so it becomes `$0`; `TRUE` is `parseFloat("true")` → `NaN` (abort). `Price=500` / `jpy` stores `50000` (¥50,000). Additional cell-value cases are in the table below. |
| `Currency` / `currency` | `.toLowerCase()`; default `usd`. Must be an unpadded ISO 4217 code. Numeric cells throw; `" USD "` becomes `" usd "` and Stripe rejects it. Written-out `EURO` becomes `euro` (not `eur`). String `"840"` is forwarded as `"840"`. A whitespace-only cell (`"   "`) is truthy, so it is forwarded as `"   "` instead of falling through to `usd`. Empty `""` still defaults to `usd`. Boolean Currency throws (`.toLowerCase is not a function`). All of those abort the rest of the sheet or fail `prices.create`. `CURRENCY` is ignored (defaults to `usd`). |
| `Description` / `description` | Optional. `DESCRIPTION` is ignored. |
| `Image URL` / `image_url` | Optional; stored as a single Stripe product image when the cell is truthy. Not scheme-checked: `javascript:`, `data:`, `file://`, protocol-relative (`//cdn.example.com/x.png`), relative (`images/foo.png`), and private-network URLs are uploaded. A whitespace-only cell (`" "`) is truthy, so it is stored instead of omitted. Excel boolean `TRUE` is truthy and is sent as `images: [true]` (Stripe rejects it). Numeric `0` is falsy (`\|\| ''`) and is omitted. |
| `Category` / `category`, `SKU` / `sku` | Copied into Stripe `metadata`. Excel often stores digits as numbers; `as string` does not convert at runtime. Stripe requires metadata values to be strings, so a numeric `SKU` / `Category` (other than falsy `0`) rejects `products.create` / `update`. Numeric SKU `0` is falsy (`0 \|\| ''`) and is **dropped**; text `"0"` is kept. Whitespace around a SKU (`"  ABC  "`) is kept as-is. The catch path retries create with the same bad metadata, throws again, and **aborts the rest of the sheet**. |
| `ID` / `id` | If set, the sync tries `products.retrieve` then `products.update`. `Id` / ` ID ` / `Product ID` do not match, so those rows always create. Numeric ID `0` is falsy and is dropped (always create). A date-formatted ID cell (Excel serial such as `45488`) is used as the Stripe retrieve key. A whitespace-only ID (`"   "`) is truthy and is passed to `products.retrieve` (usually a miss, then the catch creates a new product). A UTF-8 BOM on the **cell value** (`"\uFEFFprod_xxx"`) is part of the retrieve key. Cells are not trimmed. |

**Cell values** (headers matched; `parseFloat` / `||` / no trim). Verified against `src/catalog.ts` on `main`:

| Cell | Result |
|---|---|
| `+29.99` | `$29.99` (`parseFloat` accepts a leading plus) |
| `+ 29.99` (space after `+`) | `NaN` — abort |
| `.99` | `$0.99` |
| `29．99` (fullwidth decimal U+FF0E) | `$29.00` (parse stops at `．`) |
| `２９.９９` (fullwidth digits) | `NaN` — abort |
| `\u200B29.99` (ZWSP prefix) or BOM-prefixed price | `NaN` — abort |
| `#REF!` / `#VALUE!` / `#N/A` / `#DIV/0!` | `NaN` — abort (not treated as a blank `$0` cell) |
| Date **string** `2026-12-07` | `$2026.00` (`parseFloat` stops at `-`) |
| Date **string** `12/07/2026` | `$12.00` (`parseFloat` stops at `/`). Distinct from an Excel date **serial** (~`$46k`). |
| `1e2` / `1E2` | `$100.00` (scientific notation) |
| `0x10` | `$0.00` (`parseFloat` stops at `x`) |
| `10%` | `$10.00` |
| `29,99` (European decimal comma) | `$29.00` |
| `-29.99` (ASCII minus) | negative cents — Stripe rejects `unit_amount` |
| `−29.99` (Unicode minus) or `(29.99)` | `NaN` — abort |
| `Infinity` / `+Infinity` | `Infinity` cents — Stripe rejects |
| Whitespace-only ID / Name / Currency / SKU | kept (truthy); ID is the retrieve key; Currency is `"   "` not `usd` |
| Empty Title-Case `Name`/`Price`/`ID`/`Image URL` with a lowercase sibling column | fall through via `\|\|` to the lowercase cell |
| **Populated** Title-Case `ID`/`Name`/`Price`/`Currency` **and** a different lowercase twin | Title-Case wins via `\|\|`. A stale `ID` updates the wrong Stripe product; `id` / `name` / `price` / `currency` on the same row are ignored. Empty Title-Case still falls through (row above). |

**Sync constraints:**
- Prices are created only for **new** products. Updates change name, description, images, and metadata — not the existing price.
- A comment in `syncProductsToStripe` says it finds existing products "by ID or name". Only `ID` / `id` is implemented. There is no `products.search` / list-by-name path, so a second sync of the same names creates duplicates.
- If retrieve **or update** of an ID fails, the outer catch creates a **new** product then `prices.create`. Two distinct failures share that path:
  - **Retrieve-miss** then `prices.create` throw: uncaught. The newly created product is left with **no price**; later rows never run.
  - **Update-fail** (retrieve succeeded, `products.update` threw) then `prices.create` throw: uncaught. The original product is unchanged, a **duplicate** orphan with no price is left, and later rows never run.
- Rows without `ID` always create, so re-syncing the same spreadsheet duplicates products.
- Blank Price, section-header rows, `Price=0`, and Excel boolean `FALSE` in Price are **not skipped**. They become Stripe products with `unit_amount: 0` and can be added to the cart.
- ALL-CAPS, padded, aliased, or displaced headers miss every column. The whole sheet (or the whole first tab, including a **hidden** first tab) syncs as **Unnamed Product / `unit_amount: 0`**. That is a different failure than a blank Price under a correct `Price` header: the name is lost too. Typical triggers: `NAME`/`PRICE`, ` Name `, `\uFEFFName`, `Product Name`/`Unit Price`/`List Price`/`Item Name`/Shopify `Title`/`Variant Price`, Shopware `price.DEFAULT.gross`, TikTok `Retail Price`, Cin7 `PriceTier1`, Unleashed `Default Sell Price`, Katana `Default sales price`, ERPNext `Standard Selling Rate`, a title on row 1 with headers on row 2, a Notes/Cover tab as sheet 1, or a semicolon Shopware CSV.
- `XLSX.readFile` uses SheetJS defaults (`cellDates` is off, CSV delimiter is comma). Date-formatted Price or ID cells are numbers, indistinguishable from large dollar amounts or Stripe ids. Semicolon and tab CSVs are not sniffed.
- Lookup uses JavaScript `||`, so Excel numeric `0` and boolean `FALSE` fall through to the default on every column. Text `"0"` is kept. Whitespace-only strings do **not** fall through. When both Title-Case and lowercase headers are **populated with different values**, Title-Case wins (stale `ID` vs live `id`).
- `list_products` / `GET /api/products` return **active** products only (default limit 10 for the tool, 20 for the website unless `?limit=` is set) and do **not** expand `default_price`, so the list payload has no `unit_amount`. The website N+1 fetches `/api/products/:id` per card.
- `getProductWithPrices` (`get_product` / `GET /api/products/:id`) retrieves the product then `prices.list({ product, active: true })` with **no `limit` or `starting_after`**. Stripe's default page size is 10; `has_more` is ignored, so prices 11+ never reach the cart (`prices[0]` of an incomplete page). If `prices.list` throws after a successful retrieve, the error is **uncaught** (MCP `-32603` / website HTTP 500). There is no empty-price fallback.
- Extra export columns are **ignored** (not mapped into Stripe). `products.create` / `prices.create` only send name, description, images, metadata (`category`/`sku`), `unit_amount`, and `currency`:
  - `Interval` / `Billing Period` / `recurring` — omits `recurring`; monthly rows are one-time charges
  - `Published` / `Active` / `Status` — omits `active`; unpublished or `archived` rows still go live
  - `Lookup Key` — omits `lookup_key` (SKU is metadata only)
  - `Tax Code` / `tax_code` / `Tax class` / `Taxable` / `Tax Behavior` — omits `tax_code` / `tax_behavior`
  - `Package Quantity` / `Unit Count` — no `transform_quantity`; a 12-pack at `$24` is billed `$24` each
  - Shopify `Handle` / `Option1 Value` — two variants become two products with the same name
  - `Inventory Quantity` / `Stock` / `Quantity` / `Variant Inventory Qty` — no inventory (unlimited)
  - `Min Qty` / `Bulk Price` / `tier_price` — no `billing_scheme: tiered`
  - `Barcode` / `GTIN` / `UPC` / `EAN13` — not metadata, not `lookup_key`
  - `Requires Shipping` / `shippable` / `Weight` / `Variant Grams` — omits `shippable` / `package_dimensions`
  - `Discount` / `Discount Percent` / `Promo` — list price is used as-is
  - `Type` / `Product Type` / `Gift Card` — omits `type`; still Stripe default `good`
  - `Price EUR` / `Price GBP` / `Presentment Price` — no `currency_options`; USD-only price
  - `Statement Descriptor` / `Card Statement` — omits `statement_descriptor`
  - `URL` / `Product URL` / `url_key` / `Permalink` — omits Product `url` (`Image URL` still maps)
  - `Unit Label` / `unit_label` / `Billing Unit` — omits `unit_label`; invoices show a generic quantity, not `seat` / `license`
  - `Features` / `Marketing Features` / `Highlights` — omits `marketing_features`; Pricing Table bullets never appear
  - Magento `special_price` / `special_from_date` / `special_to_date` / `Date sale price starts` — sale window is dropped; the `Price` cell is used with no schedule (distinct from Woo `Sale price` as the unmatched *primary* header in #103)
  - `Setup Fee` / `setup_fee` / `Setup Cost` — no companion setup price; a $10 plan with a $50 onboarding charge is billed as $10 only
  - `Entitlement` / `Feature ID` / `entitlement_feature` — never calls `products.createFeature` / `entitlements.features.create`
  - `Application Fee Percent` / `application_fee_percent` / `Platform Fee` — catalog `prices.create` omits Connect fee / `transfer_data` (distinct from Connect sample checkout math)
  - `Metered` / `usage_type` / `Usage Type` / `aggregate_usage` / `transform_usage` / `Meter ID` — mints a one-time price; no `recurring.usage_type: metered`, no `billing.meters.create`
  - `Tax Rate` / `tax_rates` / `Tax Rate ID` — omits `tax_rates` (distinct from `Tax Code` / `tax_behavior` above)
  - `Destination` / `on_behalf_of` / `Connected Account` — omits destination-charge routing
  - `Nickname` / `Price Nickname` / `Price Name` — omits price `nickname`
  - `Trial Period` / `trial_period_days` / `Trial Days` — no free-trial days; still a one-time price
  - `Min Price` / `Max Price` / `custom_unit_amount` / `Preset Amount` — no pay-what-you-want slider; fixed `unit_amount`
  - `Shipping Rate` / `shipping_rates` / `shipping_options` — never calls `shippingRates.create`; Checkout has no shipping option (distinct from `Requires Shipping` / `Weight` flags above)
  - `Billing Cycle Anchor` / `cancel_at` / `Cancel At Period End` — no subscription lifecycle; still a one-time price
  - `automatic_tax` / `tax_id_collection` / `Tax ID Collection` — catalog checkout never enables Stripe Tax or VAT ID collection
- Optional tool arguments are forwarded as `undefined` (for example `starting_after` on `list_customers`). Send only the fields you intend Stripe to receive.
- Put exact `Name`, `Price`, `Currency`, `Description`, `Image URL`, `Category`, `SKU`, `ID` (or the lowercase aliases) on **row 1 of the first *visible* sheet**. Do not export a title row above the headers, ALL-CAPS, leading/trailing spaces, a UTF-8 BOM, Shopify/accounting aliases (`Title`, `Variant Price`, `Image Src`, `List Price`, `Sku`, `Product ID`), `Product Name` / `Unit Price`, or the platform exports in the table above (WooCommerce `Regular price`, QuickBooks `Sales Price`, Xero `SalesUnitPrice`, Amazon `standard_price`, PrestaShop `Price tax excluded`, eBay `*StartPrice`, Zoho `Rate`, Lightspeed `retail_price`, NetSuite `Base Price`, Etsy `TITLE`/`PRICE`, Odoo `list_price`, Salesforce `UnitPrice`, Shopware `price.DEFAULT.gross`, TikTok `Retail Price`, Cin7 `PriceTier1`, Unleashed `Default Sell Price`, Katana `Default sales price`, ERPNext `Standard Selling Rate`). Convert semicolon/tab CSVs to comma-separated before sync. Delete, unhide, or move any Notes/Cover sheet so the catalog is tab 1. Format numeric-looking `SKU` / `ID` / `Name` as **text** so `0` is not dropped. Trim ID/Name/Currency/SKU cells; do not leave spaces-only values. Rename export columns to `Name`/`Price` before sync, or wait for the matching source-fix PR.

Valid first sheet (headers in row 1):

```
Name,Price,Currency
Espresso,12.50,usd
```

Invalid (title in row 1 — every product becomes Unnamed Product at `$0`):

```
Product Catalog Q4 2026
Name,Price,Currency
Espresso,12.50,usd
```
- Format `Price` as a plain number (`12.50`), not Date, Currency, boolean, scientific notation, percent, fullwidth punctuation, Excel error tokens (`#REF!`), or text with `$` / `USD` / `_` / `,` / `k` / `%` suffixes. Leading `+29.99` and `.99` parse; `+ 29.99` does not. Format `Name`, `Currency`, `SKU`, `Category`, and `ID` as **text**, not General/Number. Trim currency codes (`usd`, not ` USD ` or `EURO`) and do not leave whitespace-only ID/Name/Currency cells.

### Product Website

The included website displays your Stripe products with:
- Product catalog with images
- Search functionality
- Shopping cart
- Stripe checkout integration
- Responsive design

Access at `http://localhost:3000`

`public/app.js` interpolates `product.name`, `product.description`, and image URLs into `innerHTML`, and builds Add to Cart as `onclick="addToCart(..., '${product.name}', ...)"`. Catalog strings from Excel / the Stripe dashboard are treated as HTML and JavaScript, not text. `web-server.ts` also enables `cors()` with no origin restriction.

Catalog and cart prices are always rendered as `$` plus `unit_amount / 100`. That is wrong for zero-decimal currencies even when Stripe stored the amount correctly.

`public/index.html` loads `https://js.stripe.com/v3/` with no Subresource Integrity hash.

### Website APIs

#### Get All Products
```bash
GET /api/products?limit=20
```

Returns `{ products: [{ id, name, description, images, metadata }] }` — no prices. The UI then calls the detail endpoint per card.

#### Get Product with Prices
```bash
GET /api/products/{productId}
```

Returns `{ product, prices: [{ id, unit_amount, currency, recurring }] }`. The cart uses `prices[0]`.

#### Create Checkout Session
```bash
POST /api/checkout
Content-Type: application/json

{
  "items": [
    { "priceId": "price_xxx", "quantity": 1 }
  ]
}
```

Successful response: `{ "sessionId": "cs_..." }`. Redirects use `DOMAIN` (default `http://localhost:3000`):

- success: `${DOMAIN}/success?session_id={CHECKOUT_SESSION_ID}`
- cancel: `${DOMAIN}/cancel`

The static UI (`public/app.js`) calls `stripe.redirectToCheckout({ sessionId })` and reads `window.STRIPE_KEY`. `public/index.html` does not set that global, and `web-server.ts` does not inject `STRIPE_PUBLISHABLE_KEY` — checkout initializes Stripe with an empty string unless you set `window.STRIPE_KEY` yourself. There are no `/success` or `/cancel` routes; those URLs 404 unless you add pages.

Stripe's `checkout.sessions.create` response includes a hosted `url`. This API drops it and returns only `sessionId`, which is why the UI depends on Stripe.js. Returning `session.url` and navigating with `window.location.href` would skip Stripe.js (and the missing publishable key) entirely.

`POST /api/checkout` always uses `mode: 'payment'`. A recurring price ID is rejected by Stripe. The handler does not validate `items`; a missing array throws inside `items.map` and returns HTTP 500.

`checkout()` in `public/app.js` does not check `response.ok`. A 5xx `{ error }` has no `sessionId` and no `else` reset, so the button stays **Processing...**.

## Available Tools

### Customers

#### `list_customers`
List all customers.

**Parameters:**
- `limit` (number, optional): Max customers to return (default: 10)
- `starting_after` (string, optional): Customer ID for pagination

#### `get_customer`
Get a specific customer.

**Parameters:**
- `customer_id` (string, required): The customer ID

#### `create_customer`
Create a new customer.

**Parameters:**
- `email` (string, required): Customer email
- `name` (string, optional): Customer name
- `description` (string, optional): Customer description

### Charges

#### `list_charges`
List charges.

**Parameters:**
- `limit` (number, optional): Max charges to return (default: 10)
- `customer` (string, optional): Filter by customer ID

#### `get_charge`
Get a specific charge.

**Parameters:**
- `charge_id` (string, required): The charge ID

### Payment Intents

#### `create_payment_intent`
Create a payment intent.

**Parameters:**
- `amount` (number, required): Amount in cents (not converted for zero-decimal currencies)
- `currency` (string, required): Currency code (e.g., "usd")
- `customer` (string, optional): Customer ID
- `description` (string, optional): Description

The result is the raw Stripe PaymentIntent, including `client_secret`.

#### `get_payment_intent`
Get a payment intent.

**Parameters:**
- `payment_intent_id` (string, required): The payment intent ID

Same raw-object return as create (includes `client_secret` when present).

### Invoices

#### `list_invoices`
List invoices.

**Parameters:**
- `limit` (number, optional): Max invoices to return (default: 10)
- `customer` (string, optional): Filter by customer ID

#### `get_invoice`
Get a specific invoice.

**Parameters:**
- `invoice_id` (string, required): The invoice ID

### Products

#### `list_products`
List all products in the Stripe catalog.

**Parameters:**
- `limit` (number, optional): Max products to return (default: 10)

#### `get_product`
Get product details with pricing information.

**Parameters:**
- `product_id` (string, required): The product ID

#### `sync_catalog`
Sync product catalog from Excel file to Stripe. Creates new products and updates existing ones.

**Parameters:**
- `file_path` (string, required): Path to the Excel catalog file (.xlsx) on the **server** filesystem

Headers must be exact `Name`/`name` and `Price`/`price` on row 1 of the first sheet (see Excel file format above). ALL-CAPS, padded, aliased (`Product Name` / `Unit Price` / `List Price` / Shopify `Title` / `Variant Price` / WooCommerce `Regular price` / QuickBooks `Sales Price` / Xero `SalesUnitPrice` / Amazon `standard_price` / PrestaShop `Price tax excluded` / eBay `*StartPrice` / Zoho `Rate` / Lightspeed `retail_price` / NetSuite `Base Price` / Etsy `TITLE`/`PRICE` / Odoo `list_price` / Salesforce `UnitPrice` / Shopware `price.DEFAULT.gross` / TikTok `Retail Price` / Cin7 `PriceTier1` / Unleashed `Default Sell Price` / Katana `Default sales price` / ERPNext `Standard Selling Rate`), title-row, first-tab-is-Notes, hidden-first-sheet, or semicolon CSV layouts become Unnamed Product at `$0`. Extra columns (`Interval`, `Published`, `Lookup Key`, `Tax Code`, `Handle`, inventory, barcode, shipping, `Discount %`, `Type`, `Price EUR`, `Statement Descriptor`, `Product URL`, `Unit Label`, `Features`, Magento `special_price`, `Setup Fee`, `Feature ID`, `Application Fee Percent`, `Metered`, `Tax Rate ID`, `Destination`, `Nickname`, `Trial Period`, `Min Price`/`Max Price`, `Shipping Rate`, `cancel_at`, `automatic_tax`) are ignored. Cell values are not trimmed; Excel error tokens, fullwidth decimals, ZWSP, and date strings are not sanitized. A missing `file_path` throws `ENOENT`. `XLSX.readFile` has no delimiter option — semicolon Shopware CSVs become one column.

## API Protocol

The server implements JSON-RPC 2.0 over HTTP POST. Tool names such as `list_customers` are **not** top-level methods.

### Methods

| Method | Purpose |
|---|---|
| `initialize` | Returns `protocolVersion: "2024-11-05"`, empty `capabilities.tools`, and `serverInfo` `{ name: "stripe-mcp", version: "1.0.0" }`. |
| `list_tools` | Returns the tool definitions (name, description, JSON Schema). |
| `call_tool` | Runs a tool. Params: `{ "name": "<tool>", "arguments": { ... } }`. Unknown tools return `-32601`. |

Any other method (including official MCP `tools/list` and `tools/call`) returns `-32601 Method not found`. Invalid JSON returns HTTP 400 / `-32700 Parse error`. Tool execution errors return `-32603` with the Stripe/Error message.

### Request Format

```json
{
  "jsonrpc": "2.0",
  "method": "call_tool",
  "params": {
    "name": "list_customers",
    "arguments": {
      "limit": 5
    }
  },
  "id": "1"
}
```

### Response Format

Successful `call_tool` results are wrapped as MCP text content (the Stripe payload is stringified):

```json
{
  "jsonrpc": "2.0",
  "result": {
    "type": "text",
    "text": "{ ... stripe object json ... }"
  },
  "id": "1"
}
```

## Docker (MCP process only)

The root `Dockerfile` copies a **pre-built** `dist/` tree (`COPY dist ./dist`) and runs `node dist/index.js` on port 8000. It does not compile TypeScript, does not copy `public/`, and does not start the website. `npm ci --only=production` runs against the lockfile; you still need `npm run build` on the host first.

`.gitignore` includes `dist`, so a clean clone (CI, another laptop) has nothing for `COPY dist`. `docker build` from git without a prior `npm run build` produces an image whose `CMD` cannot find `dist/index.js`. There is no compile stage in the Dockerfile to recover from that.

```bash
npm ci
npm run build
docker build -t stripe-mcp .
docker run --rm -p 8000:8000 \
  -e STRIPE_API_KEY=sk_test_... \
  -e MCP_API_KEY=your_secure_api_key_here \
  stripe-mcp
```

`docker-compose.yml` publishes `8000:8000` and passes only `STRIPE_API_KEY`. It starts **only** the MCP process — there is no website service, and `WEB_PORT` / `DOMAIN` / `MCP_API_KEY` are not forwarded. Auth is off in Compose even when `MCP_API_KEY` is in `.env`. It bind-mounts `./dist:/app/dist`:

- An empty or missing host `dist/` overlays the image and `node dist/index.js` fails.
- A host `MCP_API_KEY` never reaches the container unless you add it to `environment`.

If you add `- MCP_API_KEY=${MCP_API_KEY}` and the host value is empty, Compose sets the var to `""`, which **enables** auth and accepts an empty Bearer token.

## Troubleshooting

| Symptom | What to check |
|---|---|
| `401` / `Unauthorized: Missing or invalid Bearer token` | `MCP_API_KEY` is a non-empty string; send `Authorization: Bearer <same value>`. Scheme must be `Bearer`. The token is the second space-separated field only. |
| Compose logs `Authentication: disabled` despite `.env` | `docker-compose.yml` does not forward `MCP_API_KEY`. |
| Empty Bearer token is accepted | `MCP_API_KEY` is `""` (`!== undefined`). Unset the var to disable auth, or set a non-empty secret. |
| `405 Method not allowed` | Use POST. |
| `Method not found` | Use `initialize`, `list_tools`, or `call_tool` — not the tool name, and not `tools/list` / `tools/call`. |
| `Stripe API Key configured: no` | `STRIPE_API_KEY` is read at process start; restart after changing the environment. The MCP process does not load `.env` itself — export vars or use a runner that injects them. |
| Catalog sync created duplicates | Updates require a Stripe product `ID` column. Name-only rows always create. Price changes on existing IDs are ignored. A `$10.00` (NaN) Price on a **no-ID** row also creates a product twice in the catch path before aborting. |
| Catalog sync created an orphan product with no price, then stopped | An `ID` retrieve-miss **or** a successful retrieve whose `products.update` then fails, followed by `prices.create` throwing, is uncaught in the outer catch. Retrieve-miss leaves one orphan with no price. Update-fail leaves the original product unchanged **plus** a duplicate orphan with no price. Later rows never run. |
| Catalog `get_product` / website product detail 500 after the product exists | `getProductWithPrices` calls `prices.list` after retrieve. A `prices.list` error is not caught; there is no empty-price fallback. |
| Catalog `get_product` / cart missing later prices | `prices.list` is called with no `limit` / `starting_after`. Stripe default page size is 10; `has_more` is ignored. SKUs 11+ never reach `prices[0]`. |
| Dual `ID` and `id` (or `Name`/`name`, `Price`/`price`) on the same row | Title-Case wins via `\|\|` when both are populated. A stale `ID` updates the wrong Stripe product. Empty Title-Case still falls through to lowercase. |
| Catalog sync throws `ENOENT` / `-32603` | `file_path` is missing on the **server** filesystem. `XLSX.readFile` does not return an empty catalog. |
| Catalog sync throws `toLowerCase is not a function` | `Currency` in Excel is numeric. Store `usd` (text). |
| Catalog sync: `Invalid metadata: sku must be a string` | `SKU` or `Category` is a numeric Excel cell (other than `0`, which is dropped). Format the column as text. The first bad row stops the rest of the sheet. |
| Catalog SKU `0` is missing on Stripe | Numeric `0` is falsy (`\|\| ''`). Store SKU as text `"0"` if you need that value. |
| Catalog product is `$0.00` and can be checked out | Blank Price, Excel boolean `FALSE` in Price, and category-header rows default to `0`. Stripe allows a zero `unit_amount`. Put a positive numeric Price on every product row. |
| Entire catalog syncs as Unnamed Product at `$0.00` | Headers are not exact `Name`/`name` and `Price`/`price` on **row 1 of the first sheet**. ALL-CAPS (`NAME`, `PRICE`), padded (` Name `), UTF-8 BOM (`\uFEFFName`), aliases (`Product Name`, `Unit Price`, `List Price`, `Item Name`, Shopify `Title` / `Variant Price`, WooCommerce `Regular price`, QuickBooks `Sales Price`, Xero `ItemName`/`SalesUnitPrice`, Amazon `item_name`/`standard_price`, PrestaShop `Name *`/`Price tax excluded`, eBay `*Title`/`*StartPrice`, Zoho `Rate`, Lightspeed `retail_price`, NetSuite `Base Price`, Etsy `TITLE`/`PRICE`, Odoo `list_price`, Salesforce `UnitPrice`, Shopware `translations.DEFAULT.name` / `price.DEFAULT.gross`, TikTok `Product Name` / `Retail Price`, Cin7 `PriceTier1`, Unleashed `Product Description` / `Default Sell Price`, Katana `Product name` / `Default sales price`, ERPNext `Item Name` / `Standard Selling Rate`), a title/banner on row 1 with headers on row 2, a Notes/Cover tab as sheet 1, a **hidden** first sheet, or a **semicolon/tab CSV** (Shopware official export) all miss the lookup. Put Title-case headers in row 1 of the first visible tab with no spaces, or rename the export columns to `Name`/`Price`. Open #85 would scan for a header row; #70 would normalize ALL-CAPS/padded/BOM; #100/#103/#105/#107/#109/#111/#113/#116/#119/#122 would accept those platform aliases — none of those are on `main`. |
| Catalog product named Unnamed Product but priced correctly | Name header missed (`Item Name`, Shopify `Title`, Etsy `TITLE`, QuickBooks `Product/Service Name`, Xero `ItemName`, Amazon `item_name`, PrestaShop `Name *`, eBay `*Title`, TikTok / Katana `Product Name`, Unleashed `Product Description`, ERPNext `item_name`, numeric Name `0`) while `Price` matched. |
| WooCommerce / QuickBooks / Xero / Amazon / PrestaShop / eBay / Zoho / Lightspeed / NetSuite / Etsy / Odoo / Salesforce / Shopware / TikTok / Cin7 / Unleashed / Katana / ERPNext export is `$0` | Those official price columns are not `Price`/`price`. Rename to `Name` + `Price` before `sync_catalog`. Cost columns (`standard_price`, `supply_price`, `PurchasesUnitPrice`, `AverageCost`, `PurchaseTier1`, `Default Purchase Price`, `Last Cost`, `Default purchase price`, `Valuation Rate`) are also ignored. Open fixes: #103, #105, #107, #109, #111, #113, #116, #119, #122. |
| Shopware CSV is one Unnamed Product / `$0` even after renaming columns | Official Shopware 6 CSV is semicolon-delimited. `XLSX.readFile(filePath)` has no `FS` options, so the whole header line is one key. Convert to comma-separated (or `.xlsx`) before sync. Open #116 would sniff `;` / tab. |
| Cin7 named product at `$0` | `PriceTier1` is the default sell price; it is not `Price`. Do not use `AverageCost` / `PurchaseTier1` / `PriceTier2` as `Price`. Open #119. |
| Unleashed / Katana / ERPNext catalog is Unnamed Product at `$0` | Those templates have no `Name`/`Price` columns (`Product Description` + `Default Sell Price`; `Product name` + `Default sales price`; `Item Name` + `Standard Selling Rate`). Open #119 / #122. |
| Monthly / unpublished / tax-inclusive / 12-pack / variant / inventory / barcode / shipping / discount / gift-card / Markets / permalink / seat-unit / Pricing Table / Magento sale / setup-fee / entitlement / metered / Stripe Tax / trial / PWYW columns do nothing | Parser only maps Name/Price/Currency/Image URL/Category/SKU/ID. `Interval`, `Published`, `Lookup Key`, `Tax Code`, `Package Quantity`, `Handle`, `Inventory Quantity`, `Barcode`, `Requires Shipping`, `Discount %`, `Type`, `Price EUR`, `Statement Descriptor`, `Product URL`, `Unit Label`, `Features`, `special_price`, `Setup Fee`, `Feature ID`, `Application Fee Percent`, `Metered`, `Tax Rate ID`, `Destination`, `Nickname`, `Trial Period`, `Min Price`/`Max Price`, `Shipping Rate`, `cancel_at`, and `automatic_tax` are dropped. See Extra export columns above. |
| Catalog product is ~$46k | Price cell is Excel date-formatted (serial such as `46310` for a 2026 date, or `10/15` auto-converted). Store a numeric amount, not a Date. |
| Catalog product is `$2026.00` or `$12.00` from a date-looking Price | A date **string** (`2026-12-07` / `12/07/2026`) is not an Excel serial. `parseFloat` stops at `-` or `/`. Store `12.50`, not a date. |
| Catalog product is `$29.00` instead of `$29.99` | Fullwidth decimal `29．99` (U+FF0E) or European `29,99`. Use ASCII `.` as the decimal. |
| Catalog product is `$0.99` from `.99` or `$29.99` from `+29.99` | `parseFloat` accepts a leading dot and a leading plus. `+ 29.99` (space after `+`) is `NaN` and aborts. |
| Catalog product is `$100.00` from `1e2`, or `$0.00` from `0x10` | Scientific notation parses; `0x` hex does not (`parseFloat` stops at `x`). |
| Catalog sync created a nameless / spaces-only product | Whitespace-only Name (`"   "`) is truthy and is not replaced with `"Unnamed Product"`. Trim the cell. |
| Catalog sync used `"   "` as a Stripe product ID | Whitespace-only ID is truthy and is the retrieve key. Trim ID cells. |
| Catalog sync aborts after a `$10.00` / `USD12.50` / `TRUE` / `#REF!` / ZWSP Price | `parseFloat` of a leading-symbol, boolean-TRUE, Excel error token (`#REF!`), fullwidth-digit, or ZWSP-prefixed string is `NaN`; `prices.create` fails and the catch path stops the sheet. Trailing suffixes (`29.99USD`) parse; leading prefixes do not. Store a bare number. |
| Catalog sync rejects `' usd '` or `'euro'` or a spaces-only Currency | `Currency` has leading/trailing spaces, is whitespace-only (truthy, not defaulted to `usd`), or is a written-out name (`EURO` → `euro`). Use `usd` / `eur` with no padding. Boolean Currency throws `.toLowerCase is not a function`. |
| Catalog image upload fails with `images: [true]` | Excel boolean `TRUE` in Image URL is truthy and is forwarded as-is. Use an `https://` URL string. |
| JPY/KRW/VND catalog price is 100× too high | Sync always does `Math.round(price * 100)`. For zero-decimal currencies put the major unit in `Price` only after the converter is currency-aware. |
| Tool call hits Stripe with `undefined` | Required schema fields are not checked in `handleToolCall`. Omit unused optional keys from `arguments`. |
| Every MCP Stripe call fails with an API-version error | `getStripeClient` pins `2024-11-20` via `any`. Confirm that string against the installed `stripe` package (`15.12.0` ships `2024-04-10`). |
| Website checkout does nothing / Stripe.js error | `window.STRIPE_KEY` is unset. `STRIPE_PUBLISHABLE_KEY` in `.env` is unused by `web-server.ts`. |
| Checkout button stuck on **Processing...** | `checkout()` ignores HTTP status. A 5xx `{ error }` never resets the button. |
| Recurring catalog price fails at checkout | `POST /api/checkout` is `mode: 'payment'` only. |
| Checkout success/cancel 404 | `success_url` / `cancel_url` point at routes that are not implemented. |
| Docker image missing `dist/index.js` | `dist/` is gitignored. Run `npm run build` on the host before `docker build`. Do not start Compose with an empty host `dist/` bind-mount. A CI clone with no local `dist/` cannot `COPY dist`. |
| Compose has no catalog website | Root Compose defines only `stripe-mcp` on 8000. Run `npm run start:web` (or `dev:web`) on the host for port 3000. |
| JSON-RPC 401 has no `id` | Auth is checked before the body is parsed, so the 401 payload cannot echo `request.id`. |
| Process reachable from other hosts | `listen(port)` binds all interfaces; combine with auth-off-by-default only on a trusted network. |
| Connect onboarding / application fees | That flow lives in `stripe-connect-sample/`, not this MCP server. |

## License

MIT
