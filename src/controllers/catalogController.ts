import { Request, Response } from 'express';
import { memoryStore, saveStore, getCompanySettings } from '../services/storeService';
import { fetchShopifyCatalogProducts, getShopifyConfigStatus, pushShopifyInventoryLevel } from '../services/shopifyService';
import {
  fetchAmazonFbaInventory,
  getAmazonConfigStatus,
  IAmazonInventoryRow,
  parseAmazonInventoryCsv
} from '../services/amazonService';
import { computeSkuPoolMetrics, recordStockMovement } from '../services/inventoryLedgerService';

export const autoSyncShopifyAtpForSkus = async (skuIds: string[] = [], reason = 'Auto Sync') => {
  const status = getShopifyConfigStatus();
  if (!status.configured) return { pushedCount: 0, skipped: true };

  const targetSet = new Set(skuIds.filter(Boolean));
  const targets = (memoryStore.skus || []).filter((s: any) =>
    Boolean(s.shopifyInventoryItemId) && (targetSet.size === 0 || targetSet.has(s._id))
  );
  if (targets.length === 0) return { pushedCount: 0, skipped: false };

  let pushedCount = 0;
  for (const s of targets as any[]) {
    const pools = computeSkuPoolMetrics(s);
    const pushRes = await pushShopifyInventoryLevel(s.shopifyInventoryItemId, pools.atpUnits);
    if (pushRes.pushed) {
      pushedCount++;
      if (!s.channelStock) s.channelStock = { factory: pools.factoryOnHand, amazon: 0, shopify: pools.atpUnits };
      else s.channelStock.shopify = pools.atpUnits;
      s.currentStock = computeSkuTotal(s);
      s.lastChannelSyncAt = new Date().toISOString();
      recordStockMovement({
        type: 'manual_adjust',
        skuId: s._id,
        skuCode: s.skuCode,
        skuName: s.name,
        channel: 'Shopify',
        quantityDelta: pools.atpUnits,
        unit: 'units',
        balanceAfter: pools.atpUnits,
        actor: reason,
        note: `Auto-pushed ATP (${pools.atpUnits}) to Shopify`
      });
    }
  }
  if (pushedCount > 0) saveStore('skus');
  return { pushedCount, skipped: false };
};

const computeSkuTotal = (sku: any): number => {
  if (sku.channelStock) {
    const f = Number(sku.channelStock.factory) || 0;
    const a = Number(sku.channelStock.amazon) || 0;
    const sh = Number(sku.channelStock.shopify) || 0;
    const b = Number(sku.channelStock.blinkit) || 0;
    const b2b = Number(sku.channelStock.b2b) || 0;
    return f + a + sh + b + b2b;
  }
  return Number(sku.currentStock) || 0;
};

export const getSkus = async (req: Request, res: Response) => {
  try {
    const normalized = (memoryStore.skus || []).map((s: any) => {
      const factoryQty = s.channelStock ? (Number(s.channelStock.factory) || 0) : (Number(s.currentStock) || 0);
      const channelStock = {
        factory: factoryQty,
        amazon: Number(s.channelStock?.amazon) || 0,
        shopify: Number(s.channelStock?.shopify) || 0,
        blinkit: Number(s.channelStock?.blinkit) || 0,
        b2b: Number(s.channelStock?.b2b) || 0
      };
      const pools = computeSkuPoolMetrics({ ...s, channelStock });
      return {
        ...s,
        channelStock,
        committedUnits: pools.committedUnits,
        atpUnits: pools.atpUnits,
        safetyBuffer: pools.safetyBuffer,
        currentStock: s.channelStock ? computeSkuTotal({ channelStock }) : (Number(s.currentStock) || 0)
      };
    });
    return res.json(normalized);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createSku = async (req: Request, res: Response) => {
  try {
    const {
      name,
      skuCode: providedCode,
      category,
      produceSource,
      packWeightGm,
      mrp,
      sellingPrice,
      rawMaterialCost,
      labourCost,
      packagingCost,
      currentStock,
      channelStock,
      amazonAsin,
      amazonSku,
      packagingMaterialId,
      packagingMaterialName,
      safetyBuffer,
      platforms
    } = req.body;

    const supplyItem = packagingMaterialId
      ? (memoryStore.utilityStock || []).find(u => u._id === packagingMaterialId)
      : undefined;

    const rm = Number(rawMaterialCost) || 0;
    const lab = Number(labourCost) || 0;
    const pack = Number(packagingCost) || 0;
    const cogs = rm + lab + pack;
    const sp = Number(sellingPrice) || Number(mrp) || 100;
    const margin = sp > 0 ? parseFloat((((sp - cogs) / sp) * 100).toFixed(2)) : 0;

    const skuCode = (providedCode || '').trim() || `KOH-${(produceSource || 'SKU').toUpperCase().slice(0, 3)}-${packWeightGm || 100}G`;
    const initialChannel = channelStock
      ? {
          factory: Number(channelStock.factory) || 0,
          amazon: Number(channelStock.amazon) || 0,
          shopify: Number(channelStock.shopify) || 0
        }
      : {
          factory: Number(currentStock) || 0,
          amazon: 0,
          shopify: 0
        };
    const totalStock = initialChannel.factory + initialChannel.amazon + initialChannel.shopify;

    const newSku = {
      _id: `sku_${Date.now()}`,
      skuCode,
      name,
      category: category || 'Single Ingredient Powders',
      produceSource: produceSource || 'General Produce',
      packWeightGm: Number(packWeightGm) || 100,
      mrp: Number(mrp) || 299,
      sellingPrice: sp,
      rawMaterialCost: rm,
      labourCost: lab,
      packagingCost: pack,
      cogs,
      grossMarginPercent: margin,
      currentStock: totalStock,
      channelStock: initialChannel,
      amazonAsin: amazonAsin || '',
      amazonSku: amazonSku || '',
      packagingMaterialId: supplyItem?._id || packagingMaterialId || '',
      packagingMaterialName: supplyItem?.name || packagingMaterialName || '',
      safetyBuffer: Math.max(0, Number(safetyBuffer) || 0),
      reorderThreshold: 50,
      platforms: platforms || { amazon: true, blinkit: true, d2c: true, b2b: false, instamart: true, zepto: false },
      fssaiLicenseNumber: getCompanySettings().fssaiLicenseNumber,
      status: (totalStock <= 0 ? 'out_of_stock' : totalStock <= 50 ? 'low_stock' : 'active') as 'active' | 'low_stock' | 'out_of_stock' | 'discontinued'
    };

    memoryStore.skus.unshift(newSku);
    saveStore('skus');
    return res.status(201).json(newSku);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateSku = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const index = memoryStore.skus.findIndex(s => s._id === id || s.skuCode === id);
    if (index === -1) {
      return res.status(404).json({ error: 'SKU not found' });
    }

    const sku = memoryStore.skus[index] as any;
    Object.assign(sku, req.body);

    if (req.body.channelStock) {
      sku.channelStock = {
        factory: Number(req.body.channelStock.factory) || 0,
        amazon: Number(req.body.channelStock.amazon) || 0,
        shopify: Number(req.body.channelStock.shopify) || 0,
        blinkit: Number(req.body.channelStock.blinkit) || 0,
        b2b: Number(req.body.channelStock.b2b) || 0
      };
      sku.currentStock = computeSkuTotal(sku);
    } else if (req.body.currentStock !== undefined) {
      const nextTotal = Math.max(0, Number(req.body.currentStock) || 0);
      const amazon = Number(sku.channelStock?.amazon) || 0;
      const shopify = Number(sku.channelStock?.shopify) || 0;
      sku.channelStock = {
        factory: Math.max(0, nextTotal - amazon - shopify),
        amazon,
        shopify
      };
      sku.currentStock = nextTotal;
    }

    const rm = Number(sku.rawMaterialCost) || 0;
    const lab = Number(sku.labourCost) || 0;
    const pack = Number(sku.packagingCost) || 0;
    sku.cogs = rm + lab + pack;
    const sp = Number(sku.sellingPrice) || Number(sku.mrp) || 100;
    sku.grossMarginPercent = sp > 0 ? parseFloat((((sp - sku.cogs) / sp) * 100).toFixed(2)) : 0;
    sku.status = sku.currentStock <= 0 ? 'out_of_stock' : (sku.currentStock <= (sku.reorderThreshold || 50) ? 'low_stock' : 'active');

    if (req.body.packagingMaterialId !== undefined) {
      const supplyItem = (memoryStore.utilityStock || []).find(u => u._id === req.body.packagingMaterialId);
      sku.packagingMaterialId = req.body.packagingMaterialId || '';
      sku.packagingMaterialName = supplyItem?.name || req.body.packagingMaterialName || '';
    }
    if (req.body.safetyBuffer !== undefined) {
      sku.safetyBuffer = Math.max(0, Number(req.body.safetyBuffer) || 0);
    }

    memoryStore.skus[index] = sku;
    saveStore('skus');
    return res.json(sku);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const pushAtpToShopify = async (req: Request, res: Response) => {
  try {
    const skus = memoryStore.skus || [];
    let pushedCount = 0;
    const results: any[] = [];

    for (const s of skus as any[]) {
      const pools = computeSkuPoolMetrics(s);
      if (s.shopifyInventoryItemId) {
        const pushRes = await pushShopifyInventoryLevel(s.shopifyInventoryItemId, pools.atpUnits);
        if (pushRes.pushed) {
          pushedCount++;
          if (!s.channelStock) s.channelStock = { factory: pools.factoryOnHand, amazon: 0, shopify: pools.atpUnits };
          else s.channelStock.shopify = pools.atpUnits;
          s.currentStock = computeSkuTotal(s);
          s.lastChannelSyncAt = new Date().toISOString();
          recordStockMovement({
            type: 'manual_adjust',
            skuId: s._id,
            skuCode: s.skuCode,
            skuName: s.name,
            channel: 'Shopify',
            quantityDelta: pools.atpUnits,
            unit: 'units',
            balanceAfter: pools.atpUnits,
            actor: 'Admin Sync',
            note: `Pushed ATP (${pools.atpUnits}) to Shopify`
          });
        }
        results.push({ skuCode: s.skuCode, atp: pools.atpUnits, ...pushRes });
      }
    }

    if (pushedCount > 0) saveStore('skus');
    return res.json({
      success: true,
      pushedCount,
      configured: getShopifyConfigStatus().configured,
      message: pushedCount > 0
        ? `Pushed live ATP counts for ${pushedCount} SKU(s) to Shopify.`
        : 'Shopify Admin API token / inventoryItemId required for live push. Local ATP pools are up to date.',
      results
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateSkuChannels = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const index = memoryStore.skus.findIndex(s => s._id === id || s.skuCode === id);
    if (index === -1) {
      return res.status(404).json({ error: 'SKU not found' });
    }

    const sku = memoryStore.skus[index] as any;
    const prev = sku.channelStock || { factory: Number(sku.currentStock) || 0, amazon: 0, shopify: 0 };

    const factory = req.body.factory !== undefined ? Math.max(0, Number(req.body.factory) || 0) : (Number(prev.factory) || 0);
    const amazon = req.body.amazon !== undefined ? Math.max(0, Number(req.body.amazon) || 0) : (Number(prev.amazon) || 0);
    const shopify = req.body.shopify !== undefined ? Math.max(0, Number(req.body.shopify) || 0) : (Number(prev.shopify) || 0);
    const blinkit = req.body.blinkit !== undefined ? Math.max(0, Number(req.body.blinkit) || 0) : (Number(prev.blinkit) || 0);
    const b2b = req.body.b2b !== undefined ? Math.max(0, Number(req.body.b2b) || 0) : (Number(prev.b2b) || 0);

    sku.channelStock = { factory, amazon, shopify, blinkit, b2b };
    sku.currentStock = factory + amazon + shopify + blinkit + b2b;
    if (req.body.amazonAsin !== undefined) sku.amazonAsin = String(req.body.amazonAsin).trim();
    if (req.body.amazonSku !== undefined) sku.amazonSku = String(req.body.amazonSku).trim();
    if (req.body.shopifyVariantId !== undefined) sku.shopifyVariantId = String(req.body.shopifyVariantId).trim();
    if (req.body.shopifyAvailable !== undefined) sku.shopifyAvailable = Boolean(req.body.shopifyAvailable);
    sku.lastChannelSyncAt = new Date().toISOString();
    sku.status = sku.currentStock <= 0 ? 'out_of_stock' : (sku.currentStock <= (sku.reorderThreshold || 50) ? 'low_stock' : 'active');

    memoryStore.skus[index] = sku;
    saveStore('skus');

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Catalog',
      action: 'channel_stock_updated',
      title: `Channel Inventory Updated: ${sku.skuCode}`,
      description: `${sku.name} stock updated -> Amazon: ${amazon}, Shopify: ${shopify}, Factory: ${factory} (Total: ${sku.currentStock} units).`,
      entityId: sku.skuCode,
      userName: req.body.adminName || 'Admin',
      timestamp: new Date()
    });
    saveStore('activityLogs');

    return res.json({ success: true, sku });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteSku = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = memoryStore.skus.findIndex(s => s._id === id || s.skuCode === id);
    if (idx === -1) return res.status(404).json({ error: 'SKU not found' });
    const removed = memoryStore.skus.splice(idx, 1)[0];
    saveStore('skus');
    return res.json({ success: true, removed });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const syncShopifyCatalog = async (req: Request, res: Response) => {
  try {
    const result = await fetchShopifyCatalogProducts();
    if (!result.success) {
      return res.status(502).json(result);
    }

    if (!memoryStore.skus) memoryStore.skus = [];
    let createdCount = 0;
    let updatedCount = 0;

    for (const item of result.products) {
      const existing = memoryStore.skus.find((s: any) =>
        (item.skuCode && s.skuCode?.toLowerCase() === item.skuCode.toLowerCase()) ||
        (item.variantId && s.shopifyVariantId === item.variantId) ||
        s.name?.toLowerCase() === item.title.toLowerCase()
      ) as any;

      const displayTitle = item.variantTitle && item.variantTitle !== 'Default Title'
        ? `${item.title} (${item.variantTitle})`
        : item.title;

      if (existing) {
        existing.shopifyProductId = item.productId;
        existing.shopifyVariantId = item.variantId;
        existing.shopifyAvailable = item.available;
        if (!existing.channelStock) {
          existing.channelStock = { factory: Number(existing.currentStock) || 0, amazon: 0, shopify: 0 };
        }
        if (typeof item.inventoryQuantity === 'number') {
          existing.channelStock.shopify = item.inventoryQuantity;
          existing.currentStock = computeSkuTotal(existing);
        }
        if (item.price > 0) {
          existing.sellingPrice = item.price;
          if (!existing.mrp || existing.mrp < item.price) existing.mrp = item.price;
        }
        if (existing.platforms) existing.platforms.d2c = true;
        existing.lastChannelSyncAt = result.syncedAt;
        updatedCount++;
      } else {
        const shopQty = typeof item.inventoryQuantity === 'number' ? item.inventoryQuantity : 0;
        const rmCost = parseFloat(((item.packWeightGm / 1000) * 450).toFixed(2));
        const labCost = parseFloat(((item.packWeightGm / 1000) * 120).toFixed(2));
        const pkgCost = 18;
        const cogs = parseFloat((rmCost + labCost + pkgCost).toFixed(2));
        const sp = item.price > 0 ? item.price : Math.max(99, Math.round(cogs * 3));
        const margin = sp > 0 ? parseFloat((((sp - cogs) / sp) * 100).toFixed(2)) : 0;

        memoryStore.skus.push({
          _id: `sku_shop_${item.variantId}`,
          skuCode: item.skuCode,
          name: displayTitle,
          category: displayTitle.toLowerCase().includes('combo') || displayTitle.toLowerCase().includes('box') || displayTitle.toLowerCase().includes('kit')
            ? 'Combos & Kits'
            : displayTitle.toLowerCase().includes('pesarattu') || displayTitle.toLowerCase().includes('pancake')
            ? 'Breakfast Mixes'
            : 'Single Ingredient Powders',
          produceSource: item.produceSource,
          packWeightGm: item.packWeightGm,
          mrp: sp,
          sellingPrice: sp,
          rawMaterialCost: rmCost,
          labourCost: labCost,
          packagingCost: pkgCost,
          cogs,
          grossMarginPercent: margin,
          currentStock: shopQty,
          channelStock: { factory: 0, amazon: 0, shopify: shopQty },
          shopifyProductId: item.productId,
          shopifyVariantId: item.variantId,
          shopifyInventoryItemId: item.inventoryItemId,
          shopifyAvailable: item.available,
          lastChannelSyncAt: result.syncedAt,
          reorderThreshold: 50,
          platforms: { amazon: true, blinkit: true, d2c: true, b2b: true, instamart: false, zepto: false },
          fssaiLicenseNumber: getCompanySettings().fssaiLicenseNumber,
          status: shopQty > 0 ? (shopQty <= 50 ? 'low_stock' : 'active') : (item.available ? 'active' : 'out_of_stock')
        });
        createdCount++;
      }
    }

    saveStore('skus');
    return res.json({
      success: true,
      mode: result.mode,
      storeDomain: result.storeDomain,
      syncedCount: result.products.length,
      createdCount,
      updatedCount,
      message: result.message,
      skus: memoryStore.skus
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const getChannelStatus = async (req: Request, res: Response) => {
  try {
    const shopify = getShopifyConfigStatus();
    const amazon = getAmazonConfigStatus();

    const skus = memoryStore.skus || [];
    const totals = skus.reduce(
      (acc: any, s: any) => {
        const ch = s.channelStock || { factory: Number(s.currentStock) || 0, amazon: 0, shopify: 0 };
        acc.factoryUnits += Number(ch.factory) || 0;
        acc.amazonUnits += Number(ch.amazon) || 0;
        acc.shopifyUnits += Number(ch.shopify) || 0;
        acc.totalUnits += s.channelStock
          ? ((Number(ch.factory) || 0) + (Number(ch.amazon) || 0) + (Number(ch.shopify) || 0) + (Number(ch.blinkit) || 0) + (Number(ch.b2b) || 0))
          : (Number(s.currentStock) || 0);
        return acc;
      },
      { factoryUnits: 0, amazonUnits: 0, shopifyUnits: 0, totalUnits: 0 }
    );

    return res.json({
      shopify,
      amazon,
      totals
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

function applyAmazonRowsToCatalog(rows: IAmazonInventoryRow[], actor = 'Amazon Sync') {
  const skus = memoryStore.skus || [];
  let matchedCount = 0;
  let updatedCount = 0;
  const unmatchedRows: IAmazonInventoryRow[] = [];

  for (const row of rows) {
    const sellerSkuLower = (row.sellerSku || '').trim().toLowerCase();
    const asinLower = (row.asin || '').trim().toLowerCase();
    const titleLower = (row.productName || '').trim().toLowerCase();

    const match = skus.find((s: any) => {
      if (asinLower && s.amazonAsin && s.amazonAsin.toLowerCase() === asinLower) return true;
      if (sellerSkuLower && s.amazonSku && s.amazonSku.toLowerCase() === sellerSkuLower) return true;
      if (sellerSkuLower && s.skuCode && s.skuCode.toLowerCase() === sellerSkuLower) return true;
      if (titleLower && s.name && s.name.toLowerCase() === titleLower) return true;
      return false;
    }) as any;

    if (!match) {
      unmatchedRows.push(row);
      continue;
    }

    matchedCount++;
    const prevCh = match.channelStock || { factory: Number(match.currentStock) || 0, amazon: 0, shopify: 0 };
    const prevAmazon = Number(prevCh.amazon) || 0;
    const newAmazon = Math.max(0, Math.round(Number(row.fulfillableQty) || 0));

    match.channelStock = {
      ...prevCh,
      amazon: newAmazon
    };
    if (row.asin && !match.amazonAsin) match.amazonAsin = row.asin;
    if (row.sellerSku && !match.amazonSku) match.amazonSku = row.sellerSku;
    match.currentStock = computeSkuTotal(match);
    match.lastChannelSyncAt = new Date().toISOString();
    match.status = match.currentStock <= 0 ? 'out_of_stock' : (match.currentStock <= (match.reorderThreshold || 50) ? 'low_stock' : 'active');
    if (match.platforms) match.platforms.amazon = true;

    const delta = newAmazon - prevAmazon;
    if (delta !== 0) {
      updatedCount++;
      recordStockMovement({
        type: 'manual_adjust',
        skuId: match._id,
        skuCode: match.skuCode,
        skuName: match.name,
        channel: 'Amazon FBA',
        quantityDelta: delta,
        unit: 'units',
        balanceAfter: newAmazon,
        actor,
        note: `Synced Amazon FBA stock: ${prevAmazon} -> ${newAmazon} units (${row.asin || row.sellerSku})`
      });
    }
  }

  if (matchedCount > 0) saveStore('skus');
  return { matchedCount, updatedCount, unmatchedRows };
}

export const syncAmazonCatalog = async (req: Request, res: Response) => {
  try {
    const { csvText, rows: bodyRows } = req.body || {};

    let rows: IAmazonInventoryRow[] = [];
    let mode: 'sp_api' | 'csv_import' | 'json_import' = 'sp_api';

    if (typeof csvText === 'string' && csvText.trim()) {
      rows = parseAmazonInventoryCsv(csvText);
      mode = 'csv_import';
      if (rows.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'No valid rows found in CSV/TSV. Ensure columns include seller-sku/sku, asin, and afn-fulfillable-quantity/quantity.'
        });
      }
    } else if (Array.isArray(bodyRows) && bodyRows.length > 0) {
      rows = bodyRows.map((r: any) => ({
        sellerSku: String(r.sellerSku || r.sku || '').trim(),
        asin: String(r.asin || '').trim(),
        productName: r.productName ? String(r.productName) : undefined,
        fulfillableQty: Math.max(0, Math.round(Number(r.fulfillableQty ?? r.quantity ?? 0) || 0))
      }));
      mode = 'json_import';
    } else {
      const apiRes = await fetchAmazonFbaInventory();
      if (!apiRes.success) {
        return res.json({
          success: false,
          mode: 'sp_api',
          configured: getAmazonConfigStatus().configured,
          matchedCount: 0,
          updatedCount: 0,
          message: apiRes.message
        });
      }
      rows = apiRes.rows;
    }

    const applied = applyAmazonRowsToCatalog(rows, mode === 'sp_api' ? 'Amazon SP-API' : 'Amazon CSV Import');
    return res.json({
      success: true,
      mode,
      totalRows: rows.length,
      matchedCount: applied.matchedCount,
      updatedCount: applied.updatedCount,
      unmatchedCount: applied.unmatchedRows.length,
      unmatchedRows: applied.unmatchedRows.slice(0, 20),
      message: `Amazon (${mode === 'sp_api' ? 'SP-API' : 'CSV'}) matched ${applied.matchedCount}/${rows.length} row(s), updated ${applied.updatedCount} SKU(s).`
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const syncAllChannels = async (req: Request, res: Response) => {
  try {
    // 1. Pull latest Shopify products/variants
    const shopifyPull = await fetchShopifyCatalogProducts();
    const skus = memoryStore.skus || [];
    let shopifyUpdated = 0;

    if (shopifyPull.success) {
      for (const item of shopifyPull.products) {
        const titleNorm = `${item.title}${item.variantTitle ? ` - ${item.variantTitle}` : ''}`.toLowerCase();
        const match = skus.find((s: any) =>
          (item.variantId && s.shopifyVariantId === item.variantId) ||
          (item.skuCode && s.skuCode?.toLowerCase() === item.skuCode.toLowerCase()) ||
          s.name?.toLowerCase() === titleNorm ||
          s.name?.toLowerCase() === item.title.toLowerCase()
        ) as any;
        if (match) {
          match.shopifyProductId = item.productId;
          match.shopifyVariantId = item.variantId;
          match.shopifyInventoryItemId = item.inventoryItemId || match.shopifyInventoryItemId;
          match.shopifyAvailable = item.available;
          if (typeof item.inventoryQuantity === 'number') {
            if (!match.channelStock) match.channelStock = { factory: Number(match.currentStock) || 0, amazon: 0, shopify: 0 };
            match.channelStock.shopify = item.inventoryQuantity;
            match.currentStock = computeSkuTotal(match);
          }
          shopifyUpdated++;
        }
      }
      if (shopifyUpdated > 0) saveStore('skus');
    }

    // 2. Push Factory ATP to Shopify (when Admin token is configured)
    const shopifyPush = await autoSyncShopifyAtpForSkus([], 'Unified Channel Sync');

    // 3. Pull Amazon FBA via SP-API (when configured)
    const amazonStatus = getAmazonConfigStatus();
    let amazonResult: any = { configured: amazonStatus.configured, matchedCount: 0, updatedCount: 0, message: amazonStatus.message };
    if (amazonStatus.configured) {
      const apiRes = await fetchAmazonFbaInventory();
      if (apiRes.success) {
        const applied = applyAmazonRowsToCatalog(apiRes.rows, 'Amazon SP-API');
        amazonResult = { configured: true, success: true, ...applied, message: apiRes.message };
      } else {
        amazonResult = { configured: true, success: false, message: apiRes.message };
      }
    }

    return res.json({
      success: true,
      shopify: {
        configured: getShopifyConfigStatus().configured,
        pulledProducts: shopifyPull.products.length,
        updatedSkus: shopifyUpdated,
        pushedAtpCount: shopifyPush.pushedCount,
        message: shopifyPull.message
      },
      amazon: amazonResult,
      message: `Unified Sync: Shopify pulled ${shopifyPull.products.length} products (${shopifyPush.pushedCount} ATP pushed); Amazon ${amazonResult.configured ? `${amazonResult.matchedCount || 0} matched` : 'awaiting SP-API / CSV'}.`
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const getComplianceTests = async (req: Request, res: Response) => {
  try {
    return res.json(memoryStore.complianceTests);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createComplianceTest = async (req: Request, res: Response) => {
  try {
    const { skuId, skuName, testType, labName, testDate, expiryDate, reportUrl, parameterResults, notes } = req.body;

    const newTest = {
      _id: `cmp_${Date.now()}`,
      skuId,
      skuName,
      testType: testType || 'FSSAI Nutritional',
      labName: labName || 'Eurofins Labs',
      testDate: new Date(testDate || Date.now()),
      expiryDate: new Date(expiryDate || Date.now() + 180 * 24 * 60 * 60 * 1000),
      retestFrequencyMonths: 6,
      reportUrl: reportUrl || 'https://drive.google.com/sample-report.pdf',
      status: 'valid' as const,
      parameterResults: parameterResults || [{ parameter: 'Moisture', value: '4.5%', standardLimit: '<6%', passed: true }],
      verifiedBy: 'QA Lead - Dr. Sharma',
      notes: notes || ''
    };

    memoryStore.complianceTests.unshift(newTest);
    saveStore();
    return res.status(201).json(newTest);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};
