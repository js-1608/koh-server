import { Request, Response } from 'express';
import {
  memoryStore,
  saveStore,
  IStoreRetailOrder,
  IStoreRetailBatchAllocation,
  IStoreRetailOrderItem
} from '../services/storeService';
import { fetchShopifyRecentOrders, getShopifyConfigStatus } from '../services/shopifyService';
import {
  getPackageAvailableUnits,
  getExpiryMetadata,
  recordStockMovement,
  computeSkuPoolMetrics,
  transferFactoryStockToChannel
} from '../services/inventoryLedgerService';
import { autoSyncShopifyAtpForSkus } from './catalogController';

export { getPackageAvailableUnits };

const normalizeText = (v: string): string =>
  String(v || '')
    .toLowerCase()
    .replace(/\b(koh!?|powder|mix|blend|bottles?|packs?|jars?|pouch|pouches|g|gm|kg)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const resolvePackageQcStatus = (pkg: any): string => {
  const srcBatchCode = pkg.sourceBatches?.[0]?.batchCode;
  const linkedBatch = srcBatchCode
    ? (memoryStore.batches || []).find(b => b.batchCode === srcBatchCode || b._id === pkg.sourceBatches?.[0]?.batchId)
    : undefined;
  if (linkedBatch?.coa?.qaApproverName) return `qc_approved (COA: ${linkedBatch.coa.qaApproverName})`;
  if (linkedBatch?.dispatch?.status && linkedBatch.dispatch.status !== 'pending_qc') {
    return linkedBatch.dispatch.status;
  }
  return pkg.dispatch?.status || 'pending_qc';
};

const findEligibleFactoryPackagesFEFO = (item: IStoreRetailOrderItem) => {
  const packages = memoryStore.packages || [];
  const skus = memoryStore.skus || [];
  const linkedSku = skus.find(
    s =>
      (item.skuId && s._id === item.skuId) ||
      (item.skuCode && s.skuCode?.toLowerCase() === item.skuCode.toLowerCase()) ||
      (item.skuName && s.name?.toLowerCase() === item.skuName.toLowerCase())
  );
  const itemWeightGm = linkedSku?.packWeightGm || (() => {
    const m = (item.skuName || '').match(/(\d+)\s*(g|gm|kg)/i);
    if (!m) return 0;
    return m[2].toLowerCase() === 'kg' ? Number(m[1]) * 1000 : Number(m[1]);
  })();
  const itemNorm = normalizeText(linkedSku?.produceSource || item.skuName || '');

  const matching = packages.filter((pkg: any) => {
    if (pkg.packageFormat === 'bulk_sack') return false;
    if (getPackageAvailableUnits(pkg) <= 0) return false;
    const { expiryStatus } = getExpiryMetadata(pkg.expiryDate);
    if (expiryStatus === 'expired') return false;
    if (item.skuId && pkg.skuId && pkg.skuId === item.skuId) return true;
    if (linkedSku && pkg.skuId && pkg.skuId === linkedSku._id) return true;
    if (item.skuCode && pkg.skuCode && pkg.skuCode.toLowerCase() === item.skuCode.toLowerCase()) return true;
    if (item.skuName && pkg.skuName && pkg.skuName.toLowerCase() === item.skuName.toLowerCase()) return true;

    const pkgWeightGm = Math.round((Number(pkg.skuSizeKg) || 0) * 1000);
    if (itemWeightGm > 0 && pkgWeightGm > 0 && Math.abs(pkgWeightGm - itemWeightGm) > 5) return false;
    const pkgNorm = normalizeText(pkg.skuName || pkg.sourceBatches?.[0]?.produce || '');
    return Boolean(itemNorm && pkgNorm && (pkgNorm.includes(itemNorm) || itemNorm.includes(pkgNorm)));
  });

  // Sort FEFO: Earliest expiryDate first, then earliest packedAt/createdAt
  return matching.sort((a: any, b: any) => {
    const expA = new Date(a.expiryDate || '2099-12-31').getTime();
    const expB = new Date(b.expiryDate || '2099-12-31').getTime();
    if (expA !== expB) return expA - expB;
    const mfgA = new Date(a.packedAt || a.createdAt || 0).getTime();
    const mfgB = new Date(b.packedAt || b.createdAt || 0).getTime();
    return mfgA - mfgB;
  });
};

const adjustSkuFactoryStockForDispatch = (item: IStoreRetailOrderItem, deltaUnits: number) => {
  const sku = (memoryStore.skus || []).find(
    (s: any) =>
      (item.skuId && s._id === item.skuId) ||
      (item.skuCode && s.skuCode?.toLowerCase() === item.skuCode.toLowerCase()) ||
      (item.skuName && s.name?.toLowerCase() === item.skuName.toLowerCase())
  ) as any;
  if (!sku) return;
  if (!sku.channelStock) {
    sku.channelStock = { factory: Number(sku.currentStock) || 0, amazon: 0, shopify: 0 };
  }
  sku.channelStock.factory = Math.max(0, (Number(sku.channelStock.factory) || 0) + deltaUnits);
  sku.currentStock = Math.max(
    0,
    (Number(sku.channelStock.factory) || 0) +
      (Number(sku.channelStock.amazon) || 0) +
      (Number(sku.channelStock.shopify) || 0) +
      (Number(sku.channelStock.blinkit) || 0) +
      (Number(sku.channelStock.b2b) || 0)
  );
  const thresh = Number(sku.reorderThreshold) || 50;
  sku.status = sku.currentStock <= 0 ? 'out_of_stock' : sku.currentStock <= thresh ? 'low_stock' : 'active';
};

export const allocateOrderByFEFO = (order: IStoreRetailOrder, packedBy?: string) => {
  if (!order.items || order.items.length === 0) {
    throw new Error('Order has no line items to allocate.');
  }
  if (Array.isArray(order.batchAllocations) && order.batchAllocations.length > 0) {
    throw new Error(`Order ${order.orderNumber} already has FEFO batch allocations.`);
  }

  // 1. Atomic stock validation before mutating any batch
  const plan: Array<{ item: IStoreRetailOrderItem; lots: Array<{ pkg: any; take: number }> }> = [];
  for (const item of order.items) {
    const qtyNeeded = Math.max(0, Number(item.quantity) || 0);
    if (qtyNeeded <= 0) continue;

    const fefoLots = findEligibleFactoryPackagesFEFO(item);
    const totalAvail = fefoLots.reduce((sum, p) => sum + getPackageAvailableUnits(p), 0);
    if (totalAvail < qtyNeeded) {
      throw new Error(
        `Insufficient Factory Warehouse batch stock for "${item.skuName || item.skuCode}": need ${qtyNeeded} units, only ${totalAvail} sellable units available across FEFO batches.`
      );
    }

    let remainingNeed = qtyNeeded;
    const chosenLots: Array<{ pkg: any; take: number }> = [];
    for (const pkg of fefoLots) {
      if (remainingNeed <= 0) break;
      const avail = getPackageAvailableUnits(pkg);
      if (avail <= 0) continue;
      const take = Math.min(avail, remainingNeed);
      chosenLots.push({ pkg, take });
      remainingNeed -= take;
    }
    plan.push({ item, lots: chosenLots });
  }

  // 2. Apply FEFO deductions across 1 or multiple batches & save batch history against order
  const newAllocations: IStoreRetailBatchAllocation[] = [];
  const nowIso = new Date().toISOString();

  for (const entry of plan) {
    for (const { pkg, take } of entry.lots) {
      const availBefore = getPackageAvailableUnits(pkg);
      pkg.availableUnits = Math.max(0, availBefore - take);
      pkg.allocatedUnits = (Number(pkg.allocatedUnits) || 0) + take;
      pkg.warehouse = pkg.warehouse && pkg.warehouse !== 'Suryapet' ? pkg.warehouse : 'Factory Warehouse';

      const sourceBatchCodes: string[] = Array.isArray(pkg.sourceBatches)
        ? pkg.sourceBatches.map((sb: any) => sb.batchCode).filter(Boolean)
        : [];
      const primaryBatchCode = sourceBatchCodes[0] || pkg.outputId;

      newAllocations.push({
        packageId: pkg._id,
        outputId: pkg.outputId,
        packBatchCode: pkg.packBatchCode || '',
        batchCode: primaryBatchCode,
        sourceBatchCodes: sourceBatchCodes.length > 0 ? sourceBatchCodes : [pkg.outputId],
        lotNumber: pkg.lotNumber || pkg.outputId,
        skuId: pkg.skuId || entry.item.skuId,
        skuCode: pkg.skuCode || entry.item.skuCode || '',
        skuName: entry.item.skuName || pkg.skuName,
        unitsAllocated: take,
        returnedGoodUnits: 0,
        returnedDamagedUnits: 0,
        manufacturedDate: pkg.packedAt || pkg.createdAt || nowIso,
        expiryDate: pkg.expiryDate || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
        qcStatus: resolvePackageQcStatus(pkg),
        allocatedAt: nowIso
      });

      recordStockMovement({
        type: 'order_packed_fefo',
        skuId: pkg.skuId || entry.item.skuId,
        skuCode: pkg.skuCode || entry.item.skuCode || '',
        skuName: entry.item.skuName || pkg.skuName,
        batchCode: primaryBatchCode,
        outputId: pkg.outputId,
        orderNumber: order.orderNumber,
        channel: order.channel,
        quantityDelta: -take,
        unit: 'units',
        balanceAfter: pkg.availableUnits,
        actor: packedBy || 'Factory Dispatch Team',
        note: `FEFO picked ${take} units from ${primaryBatchCode} (${pkg.outputId}) for ${order.orderNumber}`
      });
    }

    adjustSkuFactoryStockForDispatch(entry.item, -Math.max(0, Number(entry.item.quantity) || 0));
  }

  order.batchAllocations = newAllocations;
  order.status = 'packed_ready_to_ship';
  order.packedAt = nowIso;
  order.packedBy = packedBy || 'Factory Dispatch Team';
  order.updatedAt = nowIso;

  const touchedSkuIds = Array.from(new Set(newAllocations.map(a => a.skuId).filter(Boolean) as string[]));
  if (touchedSkuIds.length > 0) {
    void autoSyncShopifyAtpForSkus(touchedSkuIds, 'FEFO Order Pack').catch(() => undefined);
  }
  return order;
};

// ==========================================
// FACTORY WAREHOUSE STOCK & FEFO VIEW
// ==========================================
export const getFactoryWarehouseStock = async (req: Request, res: Response) => {
  try {
    const packages = memoryStore.packages || [];
    const lots = packages
      .map((pkg: any) => {
        const availableUnits = getPackageAvailableUnits(pkg);
        const totalPacks = Number(pkg.totalPacksProduced) || 0;
        const allocatedUnits = Number(pkg.allocatedUnits) || 0;
        const returnedGoodUnits = Number(pkg.returnedGoodUnits) || 0;
        const damagedUnits = Number(pkg.damagedUnits) || 0;
        const sourceBatchCodes = Array.isArray(pkg.sourceBatches)
          ? pkg.sourceBatches.map((sb: any) => sb.batchCode).filter(Boolean)
          : [];
        const { daysToExpiry, expiryStatus } = getExpiryMetadata(pkg.expiryDate);

        return {
          packageId: pkg._id,
          outputId: pkg.outputId,
          packBatchCode: pkg.packBatchCode || '',
          batchCode: pkg.packBatchCode || sourceBatchCodes[0] || pkg.outputId,
          sourceBatchCodes,
          lotNumber: pkg.lotNumber,
          skuId: pkg.skuId,
          skuCode: pkg.skuCode || '',
          skuName: pkg.skuName,
          skuSize: pkg.skuSize,
          packageFormat: pkg.packageFormat || 'retail_pack',
          containerType: pkg.containerType || 'Pack / Jar',
          remainingBulkKg: pkg.remainingBulkKg,
          remainingSacks: pkg.remainingSacks,
          warehouse: pkg.warehouse && pkg.warehouse !== 'Suryapet' ? pkg.warehouse : 'Factory Warehouse',
          manufacturedDate: pkg.packedAt || pkg.createdAt,
          expiryDate: pkg.expiryDate,
          daysToExpiry,
          expiryStatus,
          qcStatus: resolvePackageQcStatus(pkg),
          totalPacksProduced: totalPacks,
          allocatedUnits,
          availableUnits,
          returnedGoodUnits,
          damagedUnits
        };
      })
      .sort((a: any, b: any) => new Date(a.expiryDate || '2099-12-31').getTime() - new Date(b.expiryDate || '2099-12-31').getTime());

    return res.json({
      warehouse: 'Factory Warehouse',
      totalSellableUnits: lots.reduce((s: number, l: any) => s + l.availableUnits, 0),
      totalAllocatedUnits: lots.reduce((s: number, l: any) => s + l.allocatedUnits, 0),
      totalDamagedUnits: lots.reduce((s: number, l: any) => s + l.damagedUnits, 0),
      totalReturnedGoodUnits: lots.reduce((s: number, l: any) => s + l.returnedGoodUnits, 0),
      lots
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// RETAIL ORDERS LIST & CREATION
// ==========================================
export const getRetailOrders = async (req: Request, res: Response) => {
  try {
    const { status, channel, search } = req.query;
    if (!memoryStore.retailOrders) memoryStore.retailOrders = [];

    let list = [...memoryStore.retailOrders];
    if (status && status !== 'all') {
      list = list.filter(o => o.status === status);
    }
    if (channel && channel !== 'all') {
      list = list.filter(o => o.channel.toLowerCase() === String(channel).toLowerCase());
    }
    if (search) {
      const q = String(search).toLowerCase().trim();
      list = list.filter(
        o =>
          o.orderNumber.toLowerCase().includes(q) ||
          o.customerName.toLowerCase().includes(q) ||
          (o.trackingNumber || '').toLowerCase().includes(q) ||
          o.batchAllocations.some(
            a =>
              a.batchCode.toLowerCase().includes(q) ||
              a.outputId.toLowerCase().includes(q) ||
              a.lotNumber.toLowerCase().includes(q)
          )
      );
    }

    list.sort((a, b) => new Date(b.orderDate || b.createdAt).getTime() - new Date(a.orderDate || a.createdAt).getTime());
    return res.json(list);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createRetailOrder = async (req: Request, res: Response) => {
  try {
    if (!memoryStore.retailOrders) memoryStore.retailOrders = [];
    const {
      orderNumber,
      channel = 'Shopify',
      customerName = 'Online Customer',
      customerPhone,
      shippingCity,
      items,
      totalAmount,
      autoPackFEFO,
      packedBy,
      notes
    } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Order must contain at least one item.' });
    }

    const prefix = channel.toLowerCase().includes('amazon')
      ? 'AMZ'
      : channel.toLowerCase().includes('shopify')
      ? 'KOH'
      : 'ORD';
    const generatedNo =
      (orderNumber || '').trim() || `#${prefix}-${1001 + memoryStore.retailOrders.length}`;

    const duplicate = memoryStore.retailOrders.find(
      o => o.orderNumber.toLowerCase() === generatedNo.toLowerCase()
    );
    if (duplicate) {
      return res.status(409).json({ error: `Order ${generatedNo} already exists.` });
    }

    const cleanItems: IStoreRetailOrderItem[] = items.map((it: any) => ({
      skuId: it.skuId,
      skuCode: String(it.skuCode || '').trim(),
      skuName: String(it.skuName || it.skuCode || 'Product').trim(),
      quantity: Math.max(1, Number(it.quantity) || 1),
      unitPrice: Number(it.unitPrice) || 0
    }));

    const newOrder: IStoreRetailOrder = {
      _id: `rord_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      orderNumber: generatedNo,
      channel,
      warehouse: 'Factory Warehouse',
      customerName: String(customerName).trim(),
      customerPhone,
      shippingCity,
      orderDate: new Date().toISOString(),
      status: 'pending',
      items: cleanItems,
      totalUnits: cleanItems.reduce((s, it) => s + it.quantity, 0),
      totalAmount: Number(totalAmount) || cleanItems.reduce((s, it) => s + it.quantity * (it.unitPrice || 0), 0),
      batchAllocations: [],
      returns: [],
      source: 'manual',
      notes: notes || '',
      createdAt: new Date().toISOString()
    };

    if (autoPackFEFO) {
      try {
        allocateOrderByFEFO(newOrder, packedBy);
      } catch (err: any) {
        return res.status(400).json({ error: err.message });
      }
    }

    memoryStore.retailOrders.unshift(newOrder);
    saveStore();
    return res.status(201).json(newOrder);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const packAndAllocateOrder = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { packedBy, trackingNumber, courier } = req.body || {};

    const order = (memoryStore.retailOrders || []).find(
      o => o._id === id || o.orderNumber.toLowerCase() === decodeURIComponent(id).toLowerCase()
    );
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    try {
      allocateOrderByFEFO(order, packedBy);
    } catch (allocErr: any) {
      return res.status(400).json({ error: allocErr.message });
    }

    if (trackingNumber) order.trackingNumber = trackingNumber;
    if (courier) order.courier = courier;

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Retail Dispatch',
      action: 'fefo_allocated',
      title: `FEFO Packed (${order.warehouse}): ${order.orderNumber}`,
      description: `Order ${order.orderNumber} (${order.channel}) packed ready to ship using ${order.batchAllocations.length} FEFO batch lot(s): ${order.batchAllocations.map(a => `${a.batchCode} (${a.unitsAllocated})`).join(', ')}.`,
      entityId: order.orderNumber,
      userName: packedBy || 'Factory Dispatch Desk',
      timestamp: new Date()
    });

    saveStore();
    return res.json({ success: true, order });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateRetailOrderStatus = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status, trackingNumber, courier } = req.body;
    const order = (memoryStore.retailOrders || []).find(
      o => o._id === id || o.orderNumber.toLowerCase() === decodeURIComponent(id).toLowerCase()
    );
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if ((status === 'packed_ready_to_ship' || status === 'dispatched') && order.batchAllocations.length === 0) {
      try {
        allocateOrderByFEFO(order, req.body.packedBy);
      } catch (err: any) {
        return res.status(400).json({ error: err.message });
      }
    }

    if (status) order.status = status;
    if (trackingNumber !== undefined) order.trackingNumber = trackingNumber;
    if (courier !== undefined) order.courier = courier;
    order.updatedAt = new Date().toISOString();

    saveStore('retailOrders');
    return res.json({ success: true, order });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// RETURNS HANDLING (GOOD VS DAMAGED UNDER BATCH)
// ==========================================
export const processOrderReturn = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { outputId, batchCode, quantity, condition, reason, processedBy } = req.body;

    const order = (memoryStore.retailOrders || []).find(
      o => o._id === id || o.orderNumber.toLowerCase() === decodeURIComponent(id).toLowerCase()
    );
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (!order.batchAllocations || order.batchAllocations.length === 0) {
      return res.status(400).json({ error: 'Cannot process batch return before order has FEFO batch allocations.' });
    }

    const returnQty = Math.max(0, Number(quantity) || 0);
    if (returnQty <= 0) return res.status(400).json({ error: 'Return quantity must be greater than 0.' });
    if (condition !== 'good' && condition !== 'damaged') {
      return res.status(400).json({ error: "Return condition must be 'good' or 'damaged'." });
    }

    let alloc = order.batchAllocations.find(
      a =>
        (outputId && a.outputId === outputId) ||
        (batchCode && a.batchCode.toLowerCase() === String(batchCode).toLowerCase())
    );
    if (!alloc && order.batchAllocations.length === 1) {
      alloc = order.batchAllocations[0];
    }
    if (!alloc) {
      return res.status(400).json({ error: 'Specify which allocated batch (outputId or batchCode) is being returned.' });
    }

    const alreadyReturned = (alloc.returnedGoodUnits || 0) + (alloc.returnedDamagedUnits || 0);
    if (alreadyReturned + returnQty > alloc.unitsAllocated) {
      return res.status(400).json({
        error: `Cannot return ${returnQty} units from batch ${alloc.batchCode}: ${alloc.unitsAllocated} allocated, ${alreadyReturned} already returned.`
      });
    }

    const pkg = (memoryStore.packages || []).find(
      (p: any) => p._id === alloc!.packageId || p.outputId === alloc!.outputId
    ) as any;

    if (condition === 'good') {
      alloc.returnedGoodUnits = (alloc.returnedGoodUnits || 0) + returnQty;
      if (pkg) {
        pkg.availableUnits = getPackageAvailableUnits(pkg) + returnQty;
        pkg.returnedGoodUnits = (Number(pkg.returnedGoodUnits) || 0) + returnQty;
      }
      adjustSkuFactoryStockForDispatch(
        { skuId: alloc.skuId, skuCode: alloc.skuCode, skuName: alloc.skuName, quantity: returnQty },
        returnQty
      );
      recordStockMovement({
        type: 'return_good',
        skuId: alloc.skuId,
        skuCode: alloc.skuCode,
        skuName: alloc.skuName,
        batchCode: alloc.batchCode,
        outputId: alloc.outputId,
        orderNumber: order.orderNumber,
        channel: order.channel,
        quantityDelta: returnQty,
        unit: 'units',
        balanceAfter: pkg ? pkg.availableUnits : undefined,
        actor: processedBy || 'Factory Returns Desk',
        note: `Good return restocked (+${returnQty}) back into batch ${alloc.batchCode}`
      });
    } else {
      alloc.returnedDamagedUnits = (alloc.returnedDamagedUnits || 0) + returnQty;
      if (pkg) {
        pkg.damagedUnits = (Number(pkg.damagedUnits) || 0) + returnQty;
      }
      recordStockMovement({
        type: 'return_damaged',
        skuId: alloc.skuId,
        skuCode: alloc.skuCode,
        skuName: alloc.skuName,
        batchCode: alloc.batchCode,
        outputId: alloc.outputId,
        orderNumber: order.orderNumber,
        channel: order.channel,
        quantityDelta: -returnQty,
        unit: 'units',
        balanceAfter: pkg ? pkg.damagedUnits : undefined,
        actor: processedBy || 'Factory Returns Desk',
        note: `Damaged return (${returnQty}) quarantined under ${alloc.batchCode} (excluded from sellable)`
      });
    }

    order.returns.unshift({
      _id: `ret_${Date.now()}`,
      returnedAt: new Date().toISOString(),
      skuCode: alloc.skuCode,
      skuName: alloc.skuName,
      packageId: alloc.packageId,
      outputId: alloc.outputId,
      batchCode: alloc.batchCode,
      lotNumber: alloc.lotNumber,
      quantity: returnQty,
      condition,
      reason: reason || (condition === 'good' ? 'Unopened good condition return' : 'Damaged in transit / unresellable'),
      processedBy: processedBy || 'Factory Returns Desk'
    });

    const totalAllocated = order.batchAllocations.reduce((s, a) => s + a.unitsAllocated, 0);
    const totalReturnedAll = order.batchAllocations.reduce(
      (s, a) => s + (a.returnedGoodUnits || 0) + (a.returnedDamagedUnits || 0),
      0
    );
    order.status = totalReturnedAll >= totalAllocated ? 'returned' : 'partially_returned';
    order.updatedAt = new Date().toISOString();

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Retail Dispatch',
      action: condition === 'good' ? 'return_restocked' : 'return_damaged',
      title: `Return (${condition.toUpperCase()}): ${order.orderNumber} -> ${alloc.batchCode}`,
      description:
        condition === 'good'
          ? `Restocked ${returnQty} good units of ${alloc.skuName} back into original batch ${alloc.batchCode} (${alloc.outputId}) at Factory Warehouse.`
          : `Logged ${returnQty} damaged units of ${alloc.skuName} under batch ${alloc.batchCode} (${alloc.outputId}); excluded from sellable stock.`,
      entityId: order.orderNumber,
      userName: processedBy || 'Factory Returns Desk',
      timestamp: new Date()
    });

    saveStore();
    if (condition === 'good' && alloc.skuId) {
      void autoSyncShopifyAtpForSkus([alloc.skuId], 'Good Return Restock').catch(() => undefined);
    }
    return res.json({ success: true, order, returnedCondition: condition });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// BIDIRECTIONAL TRACEABILITY & BATCH RECALL
// ==========================================
export const traceRetailOrder = async (req: Request, res: Response) => {
  try {
    const query = decodeURIComponent(req.params.orderNumber || '').trim().toLowerCase();
    if (!query) return res.status(400).json({ error: 'Order number is required' });

    const matches = (memoryStore.retailOrders || []).filter(
      o =>
        o.orderNumber.toLowerCase().includes(query) ||
        (o.externalOrderId || '').toLowerCase() === query ||
        o._id.toLowerCase() === query
    );

    if (matches.length === 0) {
      return res.status(404).json({ error: `No retail order found matching "${req.params.orderNumber}".` });
    }

    const order = matches[0];
    const enrichedBatches = order.batchAllocations.map(alloc => {
      const pkg = (memoryStore.packages || []).find((p: any) => p._id === alloc.packageId || p.outputId === alloc.outputId);
      const liveQc = pkg ? resolvePackageQcStatus(pkg) : alloc.qcStatus;
      return {
        ...alloc,
        qcStatus: liveQc,
        currentBatchSellableUnits: pkg ? getPackageAvailableUnits(pkg) : 0
      };
    });

    return res.json({
      success: true,
      order: {
        ...order,
        batchAllocations: enrichedBatches
      },
      allMatchesCount: matches.length
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const traceBatchRecall = async (req: Request, res: Response) => {
  try {
    const query = decodeURIComponent(req.params.batchQuery || '').trim().toLowerCase();
    if (!query) return res.status(400).json({ error: 'Batch code, Output ID, or Lot number is required' });

    const matchingPackages = (memoryStore.packages || []).filter(
      (pkg: any) =>
        (pkg.outputId || '').toLowerCase().includes(query) ||
        (pkg.packBatchCode || '').toLowerCase().includes(query) ||
        (pkg.lotNumber || '').toLowerCase().includes(query) ||
        (pkg.sourceBatches || []).some((sb: any) => (sb.batchCode || '').toLowerCase().includes(query))
    );

    const matchingOrders = (memoryStore.retailOrders || [])
      .filter(o =>
        o.batchAllocations.some(
          a =>
            a.batchCode.toLowerCase().includes(query) ||
            (a.packBatchCode || '').toLowerCase().includes(query) ||
            a.outputId.toLowerCase().includes(query) ||
            a.lotNumber.toLowerCase().includes(query) ||
            (a.sourceBatchCodes || []).some(c => c.toLowerCase().includes(query))
        )
      )
      .map(o => {
        const relevantAllocs = o.batchAllocations.filter(
          a =>
            a.batchCode.toLowerCase().includes(query) ||
            (a.packBatchCode || '').toLowerCase().includes(query) ||
            a.outputId.toLowerCase().includes(query) ||
            a.lotNumber.toLowerCase().includes(query) ||
            (a.sourceBatchCodes || []).some(c => c.toLowerCase().includes(query))
        );
        return {
          _id: o._id,
          orderNumber: o.orderNumber,
          channel: o.channel,
          customerName: o.customerName,
          customerPhone: o.customerPhone,
          shippingCity: o.shippingCity,
          orderDate: o.orderDate,
          packedAt: o.packedAt,
          status: o.status,
          allocationsFromBatch: relevantAllocs,
          totalUnitsFromBatch: relevantAllocs.reduce((s, a) => s + a.unitsAllocated, 0),
          returnedGoodUnits: relevantAllocs.reduce((s, a) => s + (a.returnedGoodUnits || 0), 0),
          returnedDamagedUnits: relevantAllocs.reduce((s, a) => s + (a.returnedDamagedUnits || 0), 0)
        };
      });

    return res.json({
      success: true,
      query: req.params.batchQuery,
      batches: matchingPackages.map((pkg: any) => ({
        packageId: pkg._id,
        outputId: pkg.outputId,
        batchCode: pkg.sourceBatches?.[0]?.batchCode || pkg.outputId,
        sourceBatchCodes: (pkg.sourceBatches || []).map((s: any) => s.batchCode),
        lotNumber: pkg.lotNumber,
        skuName: pkg.skuName,
        manufacturedDate: pkg.packedAt || pkg.createdAt,
        expiryDate: pkg.expiryDate,
        qcStatus: resolvePackageQcStatus(pkg),
        totalPacksProduced: pkg.totalPacksProduced,
        availableUnits: getPackageAvailableUnits(pkg),
        allocatedUnits: pkg.allocatedUnits || 0,
        returnedGoodUnits: pkg.returnedGoodUnits || 0,
        damagedUnits: pkg.damagedUnits || 0
      })),
      affectedOrdersCount: matchingOrders.length,
      affectedOrders: matchingOrders
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// AUTOMATIC CHANNEL ORDER INGESTION (SHOPIFY, AMAZON & WEBHOOKS)
// ==========================================
export const syncChannelOrders = async (req: Request, res: Response) => {
  try {
    if (!memoryStore.retailOrders) memoryStore.retailOrders = [];
    const shopifyRes = await fetchShopifyRecentOrders();
    let importedCount = 0;

    if (shopifyRes.configured && shopifyRes.orders.length > 0) {
      for (const sOrd of shopifyRes.orders) {
        const exists = memoryStore.retailOrders.some(
          o => o.externalOrderId === sOrd.externalOrderId || o.orderNumber === sOrd.orderNumber
        );
        if (exists) continue;

        const cleanItems: IStoreRetailOrderItem[] = sOrd.items.map(it => ({
          skuCode: it.skuCode,
          skuName: it.skuName,
          quantity: it.quantity,
          unitPrice: it.unitPrice
        }));

        const order: IStoreRetailOrder = {
          _id: `rord_shop_${sOrd.externalOrderId}`,
          orderNumber: sOrd.orderNumber,
          externalOrderId: sOrd.externalOrderId,
          channel: 'Shopify',
          warehouse: 'Factory Warehouse',
          customerName: sOrd.customerName,
          customerPhone: sOrd.customerPhone,
          shippingCity: sOrd.shippingCity,
          orderDate: sOrd.orderDate,
          status: 'pending',
          items: cleanItems,
          totalUnits: cleanItems.reduce((s, it) => s + it.quantity, 0),
          totalAmount: sOrd.totalAmount,
          batchAllocations: [],
          returns: [],
          source: 'shopify_sync',
          createdAt: new Date().toISOString()
        };

        memoryStore.retailOrders.unshift(order);
        importedCount++;
      }
      if (importedCount > 0) saveStore();
    }

    return res.json({
      success: true,
      importedCount,
      shopify: {
        configured: shopifyRes.configured,
        storeDomain: shopifyRes.storeDomain,
        message: shopifyRes.message
      },
      amazon: {
        configured: Boolean(process.env.AMAZON_SP_CLIENT_ID && process.env.AMAZON_SP_REFRESH_TOKEN),
        webhookEndpoint: '/api/webhooks/orders/amazon'
      },
      webhooks: {
        shopify: '/api/webhooks/orders/shopify',
        amazon: '/api/webhooks/orders/amazon',
        generic: '/api/webhooks/orders/channel'
      }
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const ingestChannelOrderWebhook = async (req: Request, res: Response) => {
  try {
    if (!memoryStore.retailOrders) memoryStore.retailOrders = [];
    const paramChannel = (req.params.channel || req.body?.channel || 'Shopify').toLowerCase();
    const body = req.body || {};

    const normalizedChannel = paramChannel.includes('amazon')
      ? 'Amazon'
      : paramChannel.includes('shopify')
      ? 'Shopify'
      : paramChannel.includes('blinkit')
      ? 'Blinkit'
      : paramChannel.includes('zepto')
      ? 'Zepto'
      : body.channel || 'Online Channel';

    // Support both native Shopify orders/create webhook payload & generic Amazon/channel payload
    const rawItems = Array.isArray(body.line_items)
      ? body.line_items
      : Array.isArray(body.OrderItems)
      ? body.OrderItems
      : Array.isArray(body.items)
      ? body.items
      : [];

    if (rawItems.length === 0) {
      return res.status(400).json({ error: 'Webhook payload missing order items (line_items / OrderItems / items).' });
    }

    const externalOrderId = String(body.id || body.AmazonOrderId || body.externalOrderId || '').trim();
    const orderNumber = String(
      body.name ||
        body.orderNumber ||
        body.AmazonOrderId ||
        (body.order_number ? `#${body.order_number}` : `WH-${Date.now().toString().slice(-6)}`)
    ).trim();

    const existing = memoryStore.retailOrders.find(
      o =>
        (externalOrderId && o.externalOrderId === externalOrderId) ||
        o.orderNumber.toLowerCase() === orderNumber.toLowerCase()
    );
    if (existing) {
      return res.status(200).json({ success: true, deduplicated: true, order: existing });
    }

    const cleanItems: IStoreRetailOrderItem[] = rawItems.map((it: any) => ({
      skuId: it.skuId,
      skuCode: String(it.sku || it.SellerSKU || it.skuCode || '').trim(),
      skuName: String(
        it.title ||
          it.Title ||
          it.skuName ||
          it.name ||
          it.sku ||
          'Product'
      ).trim(),
      quantity: Math.max(1, Number(it.quantity ?? it.QuantityOrdered ?? 1) || 1),
      unitPrice: parseFloat(it.price || it.unitPrice || it.ItemPrice?.Amount || '0') || 0
    }));

    const custObj = body.customer || {};
    const shipObj = body.shipping_address || body.ShippingAddress || {};
    const customerName =
      String(
        body.customerName ||
          `${custObj.first_name || shipObj.first_name || ''} ${custObj.last_name || shipObj.last_name || ''}`.trim() ||
          shipObj.name ||
          custObj.email ||
          `${normalizedChannel} Buyer`
      ).trim();

    const newOrder: IStoreRetailOrder = {
      _id: `rord_wh_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      orderNumber,
      externalOrderId: externalOrderId || orderNumber,
      channel: normalizedChannel,
      warehouse: 'Factory Warehouse',
      customerName,
      customerPhone: shipObj.phone || custObj.phone || body.customerPhone || '',
      shippingCity: [shipObj.city || shipObj.City, shipObj.province || shipObj.StateOrRegion].filter(Boolean).join(', '),
      orderDate: body.created_at || body.PurchaseDate || new Date().toISOString(),
      status: 'pending',
      items: cleanItems,
      totalUnits: cleanItems.reduce((s, i) => s + i.quantity, 0),
      totalAmount: parseFloat(body.total_price || body.OrderTotal?.Amount || body.totalAmount || '0') || 0,
      batchAllocations: [],
      returns: [],
      source: paramChannel.includes('amazon')
        ? 'amazon_webhook'
        : paramChannel.includes('shopify')
        ? 'shopify_webhook'
        : 'channel_webhook',
      createdAt: new Date().toISOString()
    };

    if (body.autoPackFEFO) {
      try {
        allocateOrderByFEFO(newOrder, `${normalizedChannel} Auto-Fulfillment`);
      } catch (err: any) {
        // Leave pending if stock short so Factory dispatch team sees stock shortage clearly
        newOrder.notes = `Auto-pack deferred: ${err.message}`;
      }
    }

    memoryStore.retailOrders.unshift(newOrder);
    saveStore();
    return res.status(201).json({ success: true, order: newOrder });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteRetailOrder = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = (memoryStore.retailOrders || []).findIndex(
      o => o._id === id || o.orderNumber.toLowerCase() === decodeURIComponent(id).toLowerCase()
    );
    if (idx === -1) return res.status(404).json({ error: 'Order not found' });

    const removed = memoryStore.retailOrders.splice(idx, 1)[0];

    // If order had active FEFO allocations not returned, restore remaining allocated units cleanly
    for (const alloc of (removed.batchAllocations || [])) {
      const netKept = Math.max(0, alloc.unitsAllocated - (alloc.returnedGoodUnits || 0) - (alloc.returnedDamagedUnits || 0));
      if (netKept > 0) {
        const pkg = (memoryStore.packages || []).find((p: any) => p._id === alloc.packageId || p.outputId === alloc.outputId) as any;
        if (pkg) {
          pkg.availableUnits = getPackageAvailableUnits(pkg) + netKept;
          pkg.allocatedUnits = Math.max(0, (Number(pkg.allocatedUnits) || 0) - netKept);
        }
        adjustSkuFactoryStockForDispatch(
          { skuId: alloc.skuId, skuCode: alloc.skuCode, skuName: alloc.skuName, quantity: netKept },
          netKept
        );
      }
    }

    saveStore();
    return res.json({ success: true, removed });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const transferChannelStock = async (req: Request, res: Response) => {
  try {
    const { skuId, targetChannel = 'amazon', quantity, transferredBy, note } = req.body;
    const result = transferFactoryStockToChannel({
      skuId,
      targetChannel,
      quantity: Number(quantity) || 0,
      transferredBy,
      note
    });
    void autoSyncShopifyAtpForSkus([result.sku._id], 'Channel Transfer').catch(() => undefined);
    return res.json({ success: true, ...result });
  } catch (error: any) {
    return res.status(400).json({ error: error.message });
  }
};

export const getStockMovements = async (req: Request, res: Response) => {
  try {
    const { type, skuCode, limit } = req.query;
    let list = [...(memoryStore.stockMovements || [])];
    if (type && type !== 'all') {
      list = list.filter(m => m.type === type);
    }
    if (skuCode) {
      const q = String(skuCode).toLowerCase();
      list = list.filter(m => (m.skuCode || '').toLowerCase().includes(q) || (m.skuName || '').toLowerCase().includes(q));
    }
    const max = Math.min(200, Number(limit) || 100);
    return res.json(list.slice(0, max));
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const getStructuredInventorySummary = async (req: Request, res: Response) => {
  try {
    const skus = (memoryStore.skus || []).map((s: any) => {
      const pools = computeSkuPoolMetrics(s);
      return {
        _id: s._id,
        skuCode: s.skuCode,
        name: s.name,
        category: s.category,
        packWeightGm: s.packWeightGm,
        produceSource: s.produceSource,
        packagingMaterialId: s.packagingMaterialId || '',
        packagingMaterialName: s.packagingMaterialName || '',
        amazonAsin: s.amazonAsin || '',
        shopifyAvailable: Boolean(s.shopifyAvailable),
        reorderThreshold: s.reorderThreshold || 50,
        ...pools
      };
    });

    const packages = memoryStore.packages || [];
    let nearExpiryLots = 0;
    let expiredLots = 0;
    packages.forEach((p: any) => {
      if (getPackageAvailableUnits(p) <= 0) return;
      const { expiryStatus } = getExpiryMetadata(p.expiryDate);
      if (expiryStatus === 'expired') expiredLots++;
      else if (expiryStatus === 'near_expiry') nearExpiryLots++;
    });

    return res.json({
      success: true,
      skus,
      totals: {
        factoryOnHand: skus.reduce((sum: number, x: any) => sum + x.factoryOnHand, 0),
        committedUnits: skus.reduce((sum: number, x: any) => sum + x.committedUnits, 0),
        atpUnits: skus.reduce((sum: number, x: any) => sum + x.atpUnits, 0),
        amazonFbaQty: skus.reduce((sum: number, x: any) => sum + x.amazonFbaQty, 0),
        shopifyQty: skus.reduce((sum: number, x: any) => sum + x.shopifyQty, 0),
        quickComQty: skus.reduce((sum: number, x: any) => sum + x.quickComQty, 0),
        nearExpiryLots,
        expiredLots
      },
      recentMovements: (memoryStore.stockMovements || []).slice(0, 50)
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};
