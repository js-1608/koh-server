import { Request, Response } from 'express';
import { memoryStore, saveStore } from '../services/storeService';
import { fetchShopifyCatalogProducts, getShopifyConfigStatus } from '../services/shopifyService';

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
      return {
        ...s,
        channelStock,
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
      platforms
    } = req.body;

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
      reorderThreshold: 50,
      platforms: platforms || { amazon: true, blinkit: true, d2c: true, b2b: false, instamart: true, zepto: false },
      fssaiLicenseNumber: '13621014000321',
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

    memoryStore.skus[index] = sku;
    saveStore('skus');
    return res.json(sku);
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
          fssaiLicenseNumber: '13621014000321',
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
    const amazonConfigured = Boolean(
      process.env.AMAZON_SP_CLIENT_ID &&
      process.env.AMAZON_SP_REFRESH_TOKEN
    );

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
      amazon: {
        configured: amazonConfigured,
        message: amazonConfigured
          ? 'Connected to Amazon SP-API Inventory'
          : 'Amazon SP-API keys not configured — use Edit Channels / CSV or ASIN mapping to track Amazon FBA & Seller Central inventory.'
      },
      totals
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
