import { memoryStore, saveStore, IStoreStockMovement } from './storeService';

export const getPackageAvailableUnits = (pkg: any): number => {
  if (!pkg) return 0;
  if (typeof pkg.availableUnits === 'number' && !isNaN(pkg.availableUnits)) {
    return Math.max(0, pkg.availableUnits);
  }
  const produced = Number(pkg.totalPacksProduced) || 0;
  const allocated = Number(pkg.allocatedUnits) || 0;
  return Math.max(0, produced - allocated);
};

export const getExpiryMetadata = (expiryDate?: Date | string) => {
  if (!expiryDate) {
    return { daysToExpiry: 365, expiryStatus: 'healthy' as const };
  }
  const expMs = new Date(expiryDate).getTime();
  if (isNaN(expMs)) {
    return { daysToExpiry: 365, expiryStatus: 'healthy' as const };
  }
  const daysToExpiry = Math.ceil((expMs - Date.now()) / (1000 * 60 * 60 * 24));
  const expiryStatus =
    daysToExpiry <= 0 ? ('expired' as const) : daysToExpiry <= 60 ? ('near_expiry' as const) : ('healthy' as const);
  return { daysToExpiry, expiryStatus };
};

export const recordStockMovement = (entry: Omit<IStoreStockMovement, '_id' | 'timestamp'>) => {
  if (!memoryStore.stockMovements) memoryStore.stockMovements = [];
  const movement: IStoreStockMovement = {
    _id: `mov_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
    ...entry,
    timestamp: new Date().toISOString()
  };
  memoryStore.stockMovements.unshift(movement);
  if (memoryStore.stockMovements.length > 2000) {
    memoryStore.stockMovements = memoryStore.stockMovements.slice(0, 2000);
  }
  saveStore('stockMovements');
  return movement;
};

/**
 * Computes Committed (pending online orders) and Available To Promise (ATP)
 * for any SKU in the catalog without mutating historical ledgers.
 */
export const computeSkuPoolMetrics = (sku: any) => {
  const ch = sku.channelStock || { factory: Number(sku.currentStock) || 0, amazon: 0, shopify: 0, blinkit: 0, b2b: 0 };
  const factoryOnHand = Number(ch.factory) || 0;
  const amazonFbaQty = Number(ch.amazon) || 0;
  const shopifyQty = Number(ch.shopify) || 0;
  const quickComQty = (Number(ch.blinkit) || 0) + (Number(ch.b2b) || 0);
  const safetyBuffer = Math.max(0, Number(sku.safetyBuffer) || 0);

  // Units reserved by un-packed online orders
  let committedUnits = 0;
  (memoryStore.retailOrders || []).forEach(ord => {
    if (ord.status !== 'pending') return;
    (ord.items || []).forEach(it => {
      const matched =
        (it.skuId && it.skuId === sku._id) ||
        (it.skuCode && sku.skuCode && it.skuCode.toLowerCase() === sku.skuCode.toLowerCase()) ||
        (it.skuName && sku.name && it.skuName.toLowerCase() === sku.name.toLowerCase());
      if (matched) committedUnits += Number(it.quantity) || 0;
    });
  });

  const atpUnits = Math.max(0, factoryOnHand - committedUnits - safetyBuffer);

  return {
    factoryOnHand,
    committedUnits,
    safetyBuffer,
    atpUnits,
    amazonFbaQty,
    shopifyQty,
    quickComQty,
    totalCompanyUnits: factoryOnHand + amazonFbaQty + shopifyQty + quickComQty
  };
};

/**
 * Automatically deducts linked empty bottles / pouches / labels from utilityStock
 * when Stage 5 Packing converts powder into finished SKU packs.
 */
export const deductPackagingSupplyForSku = (sku: any, packsCount: number, outputId: string, actor: string) => {
  if (!sku?.packagingMaterialId || packsCount <= 0) return null;
  const supply = (memoryStore.utilityStock || []).find(u => u._id === sku.packagingMaterialId);
  if (!supply) return null;

  const prev = Number(supply.currentStock) || 0;
  supply.currentStock = Math.max(0, prev - packsCount);
  supply.updatedAt = new Date();
  saveStore('utilityStock');

  recordStockMovement({
    type: 'supply_deducted',
    skuId: sku._id,
    skuCode: sku.skuCode,
    skuName: supply.name,
    outputId,
    quantityDelta: -packsCount,
    unit: 'pcs',
    balanceAfter: supply.currentStock,
    actor: actor || 'Packing Crew A',
    note: `Auto-deducted ${packsCount} ${supply.unit || 'pcs'} of "${supply.name}" for ${outputId} (${sku.name}).`
  });

  return supply;
};

/**
 * Transfers finished stock physically from Factory Warehouse FEFO batches to an external channel
 * (e.g., Amazon FBA, Blinkit Dark Store, B2B Partner) so company totals never double-count.
 */
export const transferFactoryStockToChannel = ({
  skuId,
  targetChannel,
  quantity,
  transferredBy,
  note
}: {
  skuId: string;
  targetChannel: 'amazon' | 'blinkit' | 'b2b';
  quantity: number;
  transferredBy?: string;
  note?: string;
}) => {
  const qty = Math.max(0, Math.round(Number(quantity) || 0));
  if (qty <= 0) throw new Error('Transfer quantity must be greater than 0.');

  const sku = (memoryStore.skus || []).find(s => s._id === skuId || s.skuCode === skuId) as any;
  if (!sku) throw new Error('SKU not found.');

  if (!sku.channelStock) {
    sku.channelStock = { factory: Number(sku.currentStock) || 0, amazon: 0, shopify: 0, blinkit: 0, b2b: 0 };
  }

  // Match Factory Warehouse FEFO non-expired packages for this SKU
  const eligibleLots = (memoryStore.packages || [])
    .filter((pkg: any) => {
      const avail = getPackageAvailableUnits(pkg);
      if (avail <= 0) return false;
      const { expiryStatus } = getExpiryMetadata(pkg.expiryDate);
      if (expiryStatus === 'expired') return false;
      return (
        (pkg.skuId && pkg.skuId === sku._id) ||
        (pkg.skuCode && sku.skuCode && pkg.skuCode.toLowerCase() === sku.skuCode.toLowerCase()) ||
        (pkg.skuName && sku.name && pkg.skuName.toLowerCase() === sku.name.toLowerCase())
      );
    })
    .sort((a: any, b: any) => new Date(a.expiryDate || '2099-12-31').getTime() - new Date(b.expiryDate || '2099-12-31').getTime());

  const totalLotAvail = eligibleLots.reduce((sum: number, p: any) => sum + getPackageAvailableUnits(p), 0);
  const currentFactoryPool = Number(sku.channelStock.factory) || 0;

  if (totalLotAvail < qty && currentFactoryPool < qty) {
    throw new Error(`Insufficient Factory Warehouse stock for "${sku.name}": requested ${qty}, available ${Math.max(totalLotAvail, currentFactoryPool)}.`);
  }

  const transferredBatches: Array<{ outputId: string; batchCode: string; units: number }> = [];
  let remainingToDeduct = qty;

  for (const pkg of eligibleLots) {
    if (remainingToDeduct <= 0) break;
    const avail = getPackageAvailableUnits(pkg);
    const take = Math.min(avail, remainingToDeduct);
    pkg.availableUnits = Math.max(0, avail - take);
    pkg.allocatedUnits = (Number(pkg.allocatedUnits) || 0) + take;
    remainingToDeduct -= take;
    transferredBatches.push({
      outputId: pkg.outputId,
      batchCode: pkg.sourceBatches?.[0]?.batchCode || pkg.outputId,
      units: take
    });
  }

  sku.channelStock.factory = Math.max(0, currentFactoryPool - qty);
  sku.channelStock[targetChannel] = (Number(sku.channelStock[targetChannel]) || 0) + qty;
  sku.currentStock =
    (Number(sku.channelStock.factory) || 0) +
    (Number(sku.channelStock.amazon) || 0) +
    (Number(sku.channelStock.shopify) || 0) +
    (Number(sku.channelStock.blinkit) || 0) +
    (Number(sku.channelStock.b2b) || 0);
  sku.lastChannelSyncAt = new Date().toISOString();

  const channelLabel = targetChannel === 'amazon' ? 'Amazon FBA' : targetChannel === 'blinkit' ? 'Blinkit / Quick-Com' : 'B2B Warehouse';
  recordStockMovement({
    type: targetChannel === 'amazon' ? 'transfer_to_fba' : 'transfer_to_quickcom',
    skuId: sku._id,
    skuCode: sku.skuCode,
    skuName: sku.name,
    batchCode: transferredBatches.map(b => `${b.batchCode}(${b.units})`).join(', ') || 'Factory Pool',
    channel: channelLabel,
    quantityDelta: qty,
    unit: 'units',
    balanceAfter: sku.channelStock[targetChannel],
    actor: transferredBy || 'Admin Logistics',
    note: note || `Transferred ${qty} units from Factory Warehouse to ${channelLabel}.`
  });

  saveStore('packages');
  saveStore('skus');

  return { sku, transferredBatches, channelLabel };
};
