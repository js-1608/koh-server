/**
 * koh! Enterprise Command Center — Amazon India (SP-API + Seller Central CSV) Inventory Sync Service
 */

export interface IAmazonConfigStatus {
  configured: boolean;
  sellerId: string | null;
  marketplaceId: string;
  endpoint: string;
  message: string;
}

export interface IAmazonInventoryRow {
  sellerSku: string;
  asin: string;
  productName?: string;
  fulfillableQty: number;
  inboundQty?: number;
  reservedQty?: number;
}

export function getAmazonConfigStatus(): IAmazonConfigStatus {
  const clientId = (process.env.AMAZON_SP_CLIENT_ID || '').trim();
  const clientSecret = (process.env.AMAZON_SP_CLIENT_SECRET || '').trim();
  const refreshToken = (process.env.AMAZON_SP_REFRESH_TOKEN || '').trim();
  const sellerId = (process.env.AMAZON_SP_SELLER_ID || '').trim() || null;
  const marketplaceId = (process.env.AMAZON_SP_MARKETPLACE_ID || 'A21TJRUUN4KGV').trim(); // Amazon.in default
  const endpoint = (process.env.AMAZON_SP_ENDPOINT || 'https://sellingpartnerapi-eu.amazon.com').trim().replace(/\/+$/, '');

  const configured = Boolean(clientId && clientSecret && refreshToken);
  return {
    configured,
    sellerId,
    marketplaceId,
    endpoint,
    message: configured
      ? `Connected to Amazon SP-API (Marketplace ${marketplaceId}${sellerId ? `, Seller ${sellerId}` : ''})`
      : 'Amazon SP-API credentials not configured in server/.env. You can sync Amazon inventory anytime via Seller Central CSV/TSV import or FBA Transfers.'
  };
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * Parses Amazon Seller Central FBA Inventory or Manage Inventory CSV/TSV export text.
 */
export function parseAmazonInventoryCsv(rawText: string): IAmazonInventoryRow[] {
  const lines = String(rawText || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);

  if (lines.length < 2) return [];

  const headerLine = lines[0];
  const delimiter = headerLine.includes('\t') ? '\t' : ',';
  const headers = splitDelimitedLine(headerLine, delimiter).map(h =>
    h.toLowerCase().replace(/[^a-z0-9]/g, '')
  );

  const findCol = (candidates: string[]) => headers.findIndex(h => candidates.some(c => h === c || h.includes(c)));

  const skuIdx = findCol(['sellersku', 'sku', 'msku']);
  const asinIdx = findCol(['asin', 'asin1']);
  const nameIdx = findCol(['productname', 'itemname', 'title']);
  const qtyIdx = findCol(['afnfulfillablequantity', 'fulfillablequantity', 'afnwarehousequantity', 'quantity', 'available']);
  const inboundIdx = findCol(['afninboundworkingquantity', 'afninboundshippedquantity', 'inbound']);
  const reservedIdx = findCol(['afnreservedquantity', 'reserved']);

  const parsed: IAmazonInventoryRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = splitDelimitedLine(lines[i], delimiter);
    const sellerSku = skuIdx >= 0 ? (cols[skuIdx] || '').trim() : '';
    const asin = asinIdx >= 0 ? (cols[asinIdx] || '').trim() : '';
    const rawQty = qtyIdx >= 0 ? cols[qtyIdx] : '0';
    const fulfillableQty = Math.max(0, Math.round(Number(String(rawQty || '0').replace(/,/g, '')) || 0));

    if (!sellerSku && !asin) continue;
    parsed.push({
      sellerSku,
      asin,
      productName: nameIdx >= 0 ? (cols[nameIdx] || '').trim() : undefined,
      fulfillableQty,
      inboundQty: inboundIdx >= 0 ? Math.max(0, Math.round(Number(cols[inboundIdx]) || 0)) : undefined,
      reservedQty: reservedIdx >= 0 ? Math.max(0, Math.round(Number(cols[reservedIdx]) || 0)) : undefined
    });
  }

  return parsed;
}

/**
 * Fetches live FBA inventory summaries via Amazon Selling Partner API (LWA OAuth + FBA Inventory v1).
 */
export async function fetchAmazonFbaInventory(): Promise<{
  success: boolean;
  isLive: boolean;
  rows: IAmazonInventoryRow[];
  message: string;
}> {
  const status = getAmazonConfigStatus();
  if (!status.configured) {
    return {
      success: false,
      isLive: false,
      rows: [],
      message: status.message
    };
  }

  try {
    const tokenRes = await fetch('https://api.amazon.com/auth/o2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: (process.env.AMAZON_SP_REFRESH_TOKEN || '').trim(),
        client_id: (process.env.AMAZON_SP_CLIENT_ID || '').trim(),
        client_secret: (process.env.AMAZON_SP_CLIENT_SECRET || '').trim()
      })
    });

    if (!tokenRes.ok) {
      const txt = await tokenRes.text();
      return {
        success: false,
        isLive: false,
        rows: [],
        message: `Amazon LWA auth failed (HTTP ${tokenRes.status}): ${txt.slice(0, 180)}`
      };
    }

    const tokenJson: any = await tokenRes.json();
    const accessToken = tokenJson.access_token;
    const rows: IAmazonInventoryRow[] = [];
    let nextToken: string | undefined;

    for (let page = 0; page < 10; page++) {
      const qs = new URLSearchParams({
        details: 'true',
        granularityType: 'Marketplace',
        granularityId: status.marketplaceId,
        marketplaceIds: status.marketplaceId
      });
      if (nextToken) qs.set('nextToken', nextToken);

      const invRes = await fetch(`${status.endpoint}/fba/inventory/v1/summaries?${qs.toString()}`, {
        method: 'GET',
        headers: {
          'x-amz-access-token': accessToken,
          'Content-Type': 'application/json'
        }
      });

      if (!invRes.ok) {
        const errBody = await invRes.text();
        return {
          success: false,
          isLive: false,
          rows,
          message: `Amazon SP-API inventory error (HTTP ${invRes.status}): ${errBody.slice(0, 180)}`
        };
      }

      const data: any = await invRes.json();
      const summaries = data?.payload?.inventorySummaries || [];
      for (const s of summaries) {
        const d = s.inventoryDetails || {};
        rows.push({
          sellerSku: String(s.sellerSku || ''),
          asin: String(s.asin || ''),
          productName: s.productName,
          fulfillableQty: Number(d.fulfillableQuantity ?? s.totalQuantity ?? 0) || 0,
          inboundQty:
            (Number(d.inboundWorkingQuantity) || 0) +
            (Number(d.inboundShippedQuantity) || 0) +
            (Number(d.inboundReceivingQuantity) || 0),
          reservedQty: Number(d.reservedQuantity?.totalReservedQuantity) || 0
        });
      }

      nextToken = data?.pagination?.nextToken;
      if (!nextToken) break;
    }

    return {
      success: true,
      isLive: true,
      rows,
      message: `Fetched ${rows.length} Amazon FBA SKU inventory records via SP-API.`
    };
  } catch (err: any) {
    return {
      success: false,
      isLive: false,
      rows: [],
      message: `Amazon SP-API connection error: ${err?.message || 'Unknown error'}`
    };
  }
}
