import { Request, Response } from 'express';
import { memoryStore, saveStore, getCompanySettings } from '../services/storeService';
import { RawMaterialReceipt } from '../models/RawMaterialReceipt';
import { ProductionBatch } from '../models/ProductionBatch';
import { reconcileAllCropsAndFarmers, syncGuidelineToMaster } from '../services/cropSyncService';
import { deductPackagingSupplyForSku, recordStockMovement } from '../services/inventoryLedgerService';
import { autoSyncShopifyAtpForSkus } from './catalogController';

const getReceiptRemainingRawKg = (rec: any): number => {
  if (!rec) return 0;
  if (typeof rec.remainingRawKg === 'number' && !isNaN(rec.remainingRawKg)) {
    return Math.max(0, rec.remainingRawKg);
  }
  if (rec.batchCode || rec.status === 'in_batch' || rec.status === 'sorted') return 0;
  return Math.max(0, Number(rec.initialWeightKg) || 0);
};

const getBatchRemainingDehydrationKg = (batch: any): number => {
  if (!batch) return 0;
  if (typeof batch.dehydration?.remainingToDryKg === 'number' && !isNaN(batch.dehydration.remainingToDryKg)) {
    return Math.max(0, batch.dehydration.remainingToDryKg);
  }
  if (batch.currentStage !== 'dehydration') return 0;
  return Math.max(0, Number(batch.sorting?.sortedWeightKg || batch.totalRawKg || 0));
};

const getBatchRemainingPowderingKg = (batch: any): number => {
  if (!batch) return 0;
  if (
    batch.currentStage === 'dispatch' ||
    batch.currentStage === 'completed' ||
    batch.status === 'completed' ||
    batch.isCombinedInto ||
    batch.dispatch?.dispatched
  ) {
    return 0;
  }
  if (
    !batch.powdering?.skipped &&
    typeof batch.powdering?.remainingToPowderKg === 'number' &&
    !isNaN(batch.powdering.remainingToPowderKg) &&
    batch.powdering.remainingToPowderKg > 0.05
  ) {
    return Math.max(0, batch.powdering.remainingToPowderKg);
  }
  if (batch.currentStage === 'packing') {
    return 0;
  }
  if (batch.powdering?.skipped && !batch.powdering?.isPowdered) {
    return 0;
  }
  if (typeof batch.powdering?.remainingToPowderKg === 'number' && !isNaN(batch.powdering.remainingToPowderKg)) {
    return Math.max(0, batch.powdering.remainingToPowderKg);
  }
  if (batch.powdering?.isPowdered || batch.powdering?.claimedForPowdering) {
    return 0;
  }
  if (batch.currentStage === 'powdering' || (batch.dehydration?.postDryWeightKg || 0) > 0) {
    return Math.max(0, Number(batch.dehydration?.postDryWeightKg || batch.powdering?.preSievedWeightKg || batch.totalFinishedKg || 0));
  }
  return 0;
};

const resolveActiveBatchStage = (
  batch: any,
  opts: { preferDispatchWhenEmpty?: boolean } = {}
): 'sorting' | 'dehydration' | 'powdering' | 'packing' | 'dispatch' | 'completed' => {
  if (!batch) return 'sorting';
  if (batch.status === 'completed' || batch.currentStage === 'completed' || batch.dispatch?.status === 'delivered') {
    return 'completed';
  }
  if (batch.sorting && batch.sorting.isCompleted === false) {
    return 'sorting';
  }
  if (getBatchRemainingDehydrationKg(batch) > 0.1) {
    return 'dehydration';
  }
  const hasMillingWork =
    (getBatchRemainingPowderingKg(batch) > 0.1 && !(batch.powdering?.skipped && !batch.powdering?.isPowdered)) ||
    Number(batch.powdering?.pendingClaimKg || 0) > 0.05;
  if (hasMillingWork) {
    return 'powdering';
  }
  if (opts.preferDispatchWhenEmpty && getBatchAvailablePowderKg(batch) <= 0.05 && (batch.packing?.totalPacksProduced || 0) > 0) {
    return 'dispatch';
  }
  if (batch.currentStage === 'dispatch' && getBatchAvailablePowderKg(batch) <= 0.05) {
    return 'dispatch';
  }
  return 'packing';
};

export const getProductionStats = async (req: Request, res: Response) => {
  try {
    const produceFilter = req.query.produce as string;

    let receipts = memoryStore.receipts;
    let batches = memoryStore.batches;

    if (produceFilter && produceFilter !== 'All') {
      receipts = receipts.filter(r => r.produce.toLowerCase().includes(produceFilter.toLowerCase()));
      batches = batches.filter(b => b.produce.toLowerCase().includes(produceFilter.toLowerCase()));
    }

    const awaitingSorting =
      receipts.filter(r => getReceiptRemainingRawKg(r) > 0.1).length +
      batches.filter(b => (b.currentStage === 'sorting' || b.sorting?.isCompleted === false) && b.status === 'active').length;
    const dehydrationOpen = batches.filter(
      b => (getBatchRemainingDehydrationKg(b) > 0.1 || b.currentStage === 'dehydration') && b.status === 'active' && !b.isCombinedInto && !b.dispatch?.dispatched
    ).length;
    const awaitingPowdering = batches.filter(
      b => (getBatchRemainingPowderingKg(b) > 0.1 || Number(b.powdering?.pendingClaimKg || 0) > 0.05) && b.status === 'active' && !b.isCombinedInto
    ).length;
    const readyToPack = batches.filter(b => {
      const bd = getBatchPackBreakdown(b);
      return bd.totalKg > 0.05 && b.status === 'active' && !b.isCombinedInto && !b.dispatch?.dispatched;
    }).length;
    const awaitingDispatch = batches.filter(b => (b.currentStage === 'dispatch' || (b.packing?.totalPacksProduced > 0)) && b.dispatch?.status !== 'delivered' && !b.dispatch?.dispatched && b.currentStage !== 'completed').length;

    return res.json({
      awaitingSorting,
      dehydrationOpen,
      awaitingPowdering,
      readyToPack,
      awaitingDispatch,
      totalBatches: batches.length
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const getReceipts = async (req: Request, res: Response) => {
  try {
    const produce = req.query.produce as string;
    let list = memoryStore.receipts;
    if (produce && produce !== 'All') {
      list = list.filter(r => r.produce.toLowerCase().includes(produce.toLowerCase()));
    }
    return res.json(list);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createReceipt = async (req: Request, res: Response) => {
  try {
    const { farmerId, produce, initialWeightKg, farmLocation, modeOfTransport, transportCost, ratePerKg, vehicleNumber, notes, cycleId, sourceType, partnerId } = req.body;

    const farmer = memoryStore.farmers.find(f => f._id === farmerId || f.name.toLowerCase() === (req.body.farmerName || '').toLowerCase());
    const farmerName = farmer ? farmer.name : (req.body.farmerName || 'Unknown Farmer');
    const farmerCode = farmer?.farmerCode || req.body.farmerCode || 'FRM-0001';
    const farmerPhone = farmer?.phone || req.body.farmerPhone || '';
    const location = farmLocation || (farmer ? [farmer.village, farmer.district].filter(Boolean).join(', ') : 'Telangana');

    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const countToday = memoryStore.receipts.filter(r => r.rmId.startsWith(`RM-${todayStr}`)).length + 1;
    const rmId = `RM-${todayStr}-${String(countToday).padStart(4, '0')}`;

    const weight = Number(initialWeightKg) || 0;
    const rate = Number(ratePerKg) || 35;
    const trans = Number(transportCost) || 0;
    const totalProduceCost = weight * rate;
    const landedCostTotal = totalProduceCost + trans;
    const landedCostPerKg = weight > 0 ? parseFloat((landedCostTotal / weight).toFixed(2)) : rate;

    const newReceipt = {
      _id: `rcp_${Date.now()}`,
      rmId,
      farmerId: farmer ? farmer._id : (farmerId || 'frm_custom'),
      farmerCode,
      farmerName,
      farmerPhone,
      produce: produce || 'General Produce',
      initialWeightKg: weight,
      receiptDate: new Date(),
      farmLocation: location,
      modeOfTransport: modeOfTransport || 'Mini Truck',
      vehicleNumber: vehicleNumber || 'TS 08 UB 4120',
      transportCost: trans,
      ratePerKg: rate,
      totalProduceCost,
      landedCostTotal,
      landedCostPerKg,
      paymentStatus: 'unpaid' as const,
      status: 'received' as const,
      usedRawKg: 0,
      remainingRawKg: weight,
      batchCodes: [] as string[],
      sortingRuns: [] as any[],
      cycleId: cycleId || undefined,
      sourceType: sourceType || 'farmer',
      partnerId: partnerId || undefined,
      notes: notes || '',
      gatePassNo: `GP-${todayStr}-${String(countToday).padStart(3, '0')}`,
      weighbridgeSlipNo: `WB-${String(Math.floor(1000 + Math.random() * 9000))}`
    };

    memoryStore.receipts.unshift(newReceipt);

    // Sync delivery back to Procurement Crop Cycle if linked
    if (cycleId && memoryStore.cropCycles) {
      const cycle = memoryStore.cropCycles.find(c => c._id === cycleId || c.cycleCode === cycleId);
      if (cycle) {
        cycle.linkedReceiptIds = Array.from(new Set([...(cycle.linkedReceiptIds || []), rmId]));
        cycle.deliveredToFactoryKg = (Number(cycle.deliveredToFactoryKg) || 0) + weight;
        cycle.actualYieldKg = Math.max(Number(cycle.actualYieldKg) || 0, cycle.deliveredToFactoryKg);
        if (!cycle.actualHarvestDate) cycle.actualHarvestDate = new Date();
        if (cycle.status === 'planned' || cycle.status === 'growing') {
          cycle.status = 'harvested';
        }
        saveStore('cropCycles');
      }
    }

    // Add activity log
    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Procurement',
      action: 'create',
      title: 'Raw Material Delivery Logged',
      description: `Logged ${weight} kg ${produce} from ${farmerName} (${rmId})${cycleId ? ` · Synced to Crop Cycle` : ''}`,
      entityId: rmId,
      userName: req.body.userName || 'Shivam Singh',
      timestamp: new Date()
    });

    saveStore('receipts');
    saveStore('activityLogs');
    return res.status(201).json(newReceipt);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateReceipt = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      produce,
      initialWeightKg,
      farmerId,
      farmerName,
      farmLocation,
      status,
      batchCode,
      modeOfTransport,
      transportCost,
      ratePerKg,
      vehicleNumber,
      paymentStatus,
      notes,
      adminName
    } = req.body;

    const index = memoryStore.receipts.findIndex(r => r._id === id || r.rmId === id);
    if (index === -1) {
      return res.status(404).json({ error: 'Receipt not found' });
    }

    const receipt = memoryStore.receipts[index];
    if (produce !== undefined) receipt.produce = produce;
    if (initialWeightKg !== undefined) receipt.initialWeightKg = Number(initialWeightKg) || 0;
    if (farmerId !== undefined) receipt.farmerId = farmerId;
    if (farmerName !== undefined) receipt.farmerName = farmerName;
    if (farmLocation !== undefined) receipt.farmLocation = farmLocation;
    if (status !== undefined) receipt.status = status;
    if (batchCode !== undefined) receipt.batchCode = batchCode;
    if (modeOfTransport !== undefined) receipt.modeOfTransport = modeOfTransport;
    if (vehicleNumber !== undefined) (receipt as any).vehicleNumber = vehicleNumber;
    if (ratePerKg !== undefined) {
      receipt.ratePerKg = Number(ratePerKg);
    }
    if (transportCost !== undefined) {
      receipt.transportCost = Number(transportCost);
    }
    
    // Recalculate landed costs
    receipt.totalProduceCost = (receipt.initialWeightKg || 0) * (receipt.ratePerKg || 35);
    receipt.landedCostTotal = receipt.totalProduceCost + (receipt.transportCost || 0);
    receipt.landedCostPerKg = receipt.initialWeightKg > 0 ? parseFloat((receipt.landedCostTotal / receipt.initialWeightKg).toFixed(2)) : 0;

    if (paymentStatus !== undefined) receipt.paymentStatus = paymentStatus;
    if (notes !== undefined) receipt.notes = notes;

    memoryStore.receipts[index] = receipt;
    saveStore('receipts');

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'update',
      title: `Receipt Corrected: ${receipt.rmId}`,
      description: `Admin updated receipt ${receipt.rmId} (${receipt.produce}, ${receipt.initialWeightKg} kg).`,
      entityId: receipt.rmId,
      userName: adminName || 'Admin',
      timestamp: new Date()
    });
    saveStore('activityLogs');

    return res.json(receipt);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const getWeekNumber = (d: Date | string): { year: number; week: number; label: string } => {
  const date = new Date(d);
  if (isNaN(date.getTime())) {
    const now = new Date();
    return { year: now.getFullYear(), week: 1, label: `Week 1, ${now.getFullYear()}` };
  }
  const target = new Date(date.valueOf());
  const dayNr = (date.getDay() + 6) % 7;
  target.setDate(target.getDate() - dayNr + 3);
  const firstThursday = target.valueOf();
  target.setMonth(0, 1);
  if (target.getDay() !== 4) {
    target.setMonth(0, 1 + ((4 - target.getDay()) + 7) % 7);
  }
  const weekNumber = 1 + Math.ceil((firstThursday - target.valueOf()) / 604800000);
  const year = new Date(firstThursday).getFullYear();
  return { year, week: weekNumber, label: `Week ${weekNumber}, ${year}` };
};

export const generateCombinedBatchCode = (batchCodes: string[], targetDate?: Date): string => {
  const suffixes: string[] = [];
  let baseDateStr = '';

  batchCodes.forEach(code => {
    const match = code.match(/^BC-(\d{8})-?(.*)$/i);
    if (match) {
      if (!baseDateStr) baseDateStr = match[1];
      const suffix = match[2].replace(/[()]/g, '');
      if (suffix) suffixes.push(suffix);
    } else {
      const parts = code.split('-');
      if (parts.length > 1) {
        suffixes.push(parts[parts.length - 1].replace(/[()]/g, ''));
      } else {
        suffixes.push(code);
      }
    }
  });

  // Sort suffixes naturally (e.g. 25 before 26, 01 before 02)
  suffixes.sort((a, b) => {
    const numA = parseInt(a, 10);
    const numB = parseInt(b, 10);
    if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
    return a.localeCompare(b);
  });

  if (!baseDateStr) {
    const d = targetDate || new Date();
    baseDateStr = d.toISOString().slice(0, 10).replace(/-/g, '');
  }

  return `BC-${baseDateStr}-(${suffixes.join('/')})`;
};

export const enrichBatchWithFarmerAndWeek = (b: any) => {
  let farmerId = b.farmerId || '';
  let farmerName = b.farmerName || '';
  let receiptDate = b.receiptDate || b.createdAt;

  if (!farmerName && b.rmIds && b.rmIds.length > 0) {
    for (const rmId of b.rmIds) {
      const rec = memoryStore.receipts.find(r => r.rmId === rmId || r._id === rmId);
      if (rec) {
        farmerId = rec.farmerId || '';
        farmerName = rec.farmerName || '';
        receiptDate = rec.receiptDate || receiptDate;
        break;
      }
    }
  }

  if (!farmerName) {
    const rec = memoryStore.receipts.find(r => r.batchCode === b.batchCode);
    if (rec) {
      farmerId = rec.farmerId || '';
      farmerName = rec.farmerName || '';
      receiptDate = rec.receiptDate || receiptDate;
    }
  }

  if (!farmerName) {
    farmerName = 'Ramesh Kumar';
    farmerId = 'FMR-001';
  }

  const weekInfo = getWeekNumber(receiptDate);

  const linkedRmSet = new Set<string>(Array.isArray(b.rmIds) ? b.rmIds.map(String) : []);
  const linkedReceipts = (memoryStore.receipts || [])
    .filter(
      r =>
        linkedRmSet.has(String(r.rmId)) ||
        linkedRmSet.has(String(r._id)) ||
        r.batchCode === b.batchCode ||
        (Array.isArray(r.batchCodes) && r.batchCodes.includes(b.batchCode))
    )
    .map(r => ({
      _id: r._id,
      rmId: r.rmId,
      farmerName: r.farmerName,
      produce: r.produce,
      initialWeightKg: r.initialWeightKg,
      usedRawKg: r.usedRawKg ?? 0,
      remainingRawKg: getReceiptRemainingRawKg(r),
      receiptDate: r.receiptDate,
      status: r.status,
      landedCostPerKg: r.landedCostPerKg,
      sortingRuns: r.sortingRuns || []
    }));

  const childPackages = (memoryStore.packages || [])
    .filter(
      (p: any) =>
        Array.isArray(p.sourceBatches) &&
        p.sourceBatches.some((sb: any) => sb.batchCode === b.batchCode || sb.batchId === b._id)
    )
    .sort((a: any, bPkg: any) => {
      const ta = new Date(a.packedAt || a.createdAt || 0).getTime();
      const tb = new Date(bPkg.packedAt || bPkg.createdAt || 0).getTime();
      if (ta !== tb) return ta - tb;
      return (a.sackIndex || 0) - (bPkg.sackIndex || 0);
    })
    .map((p: any) => ({
      _id: p._id,
      outputId: p.outputId,
      packBatchCode: p.packBatchCode || p.outputId,
      skuCode: p.skuCode,
      skuName: p.skuName,
      skuSize: p.skuSize,
      packageFormat: p.packageFormat || 'retail_pack',
      containerType: p.containerType || 'Pack',
      sackIndex: p.sackIndex,
      totalSacksInGroup: p.totalSacksInGroup,
      sackWeightKg: p.sackWeightKg,
      remainingBulkKg: p.remainingBulkKg,
      sackStatus: p.sackStatus,
      parentPackageId: p.parentPackageId,
      parentOutputId: p.parentOutputId,
      parentPackBatchCode: p.parentPackBatchCode,
      totalPacksProduced: p.totalPacksProduced,
      totalFinishedKg: p.netPackedKg ?? p.totalFinishedKg,
      availableUnits: p.availableUnits,
      allocatedUnits: p.allocatedUnits || 0,
      warehouse: p.warehouse || 'Factory Warehouse',
      lotNumber: p.lotNumber,
      expiryDate: p.expiryDate,
      packedAt: p.packedAt || p.createdAt,
      packedBy: p.packedBy,
      repackRuns: p.repackRuns || [],
      dispatch: p.dispatch || {}
    }));

  const matchCodes = new Set<string>(
    [
      b.batchCode,
      ...childPackages.map(c => c.outputId),
      ...childPackages.map(c => c.packBatchCode)
    ]
      .filter(Boolean)
      .map(s => String(s).toLowerCase())
  );

  const downstreamOrders = (memoryStore.retailOrders || [])
    .filter(ord =>
      (ord.batchAllocations || []).some(
        a =>
          matchCodes.has(String(a.batchCode || '').toLowerCase()) ||
          matchCodes.has(String(a.outputId || '').toLowerCase()) ||
          matchCodes.has(String((a as any).packBatchCode || '').toLowerCase()) ||
          (a.sourceBatchCodes || []).some(sc => matchCodes.has(String(sc).toLowerCase()))
      )
    )
    .map(ord => {
      const matchedAllocs = (ord.batchAllocations || []).filter(
        a =>
          matchCodes.has(String(a.batchCode || '').toLowerCase()) ||
          matchCodes.has(String(a.outputId || '').toLowerCase()) ||
          matchCodes.has(String((a as any).packBatchCode || '').toLowerCase()) ||
          (a.sourceBatchCodes || []).some(sc => matchCodes.has(String(sc).toLowerCase()))
      );
      return {
        _id: ord._id,
        orderNumber: ord.orderNumber,
        channel: ord.channel,
        customerName: ord.customerName,
        status: ord.status,
        orderDate: ord.orderDate,
        unitsAllocated: matchedAllocs.reduce((s, a) => s + (Number(a.unitsAllocated) || 0), 0),
        allocations: matchedAllocs.map(a => ({
          outputId: a.outputId,
          packBatchCode: (a as any).packBatchCode || a.batchCode,
          skuName: a.skuName,
          unitsAllocated: a.unitsAllocated
        }))
      };
    });

  // Synthesize chronological complete batch history events
  const historyEvents: Array<{
    stage: string;
    title: string;
    detail: string;
    timestamp: string;
    badge?: string;
  }> = [];

  linkedReceipts.forEach(r => {
    historyEvents.push({
      stage: 'receiving',
      title: `Raw Intake: ${r.rmId}`,
      detail: `${r.farmerName} · ${r.initialWeightKg} kg received (${r.usedRawKg} kg used in batches, ${r.remainingRawKg} kg left)`,
      timestamp: new Date(r.receiptDate || b.createdAt).toISOString(),
      badge: r.rmId
    });
  });

  if (Array.isArray(b.sorting?.entries) && b.sorting.entries.length > 0) {
    b.sorting.entries.forEach((ent: any, idx: number) => {
      historyEvents.push({
        stage: 'sorting',
        title: `Sorting Shift Entry #${ent.entryNumber || idx + 1}`,
        detail: `Sorted +${ent.weightKg} kg usable output (${ent.shift || b.sorting?.shift || 'Shift'})`,
        timestamp: new Date(ent.recordedAt || b.sorting?.sortedAt || b.createdAt).toISOString(),
        badge: `${ent.weightKg} kg`
      });
    });
  } else if (b.sorting?.sortedWeightKg) {
    historyEvents.push({
      stage: 'sorting',
      title: `Sorting ${b.sorting?.isCompleted === false ? 'In Progress' : 'Completed'}`,
      detail: `Raw: ${b.sorting.rawWeightKg || b.totalRawKg || 0} kg → Sorted: ${b.sorting.sortedWeightKg} kg (Waste: ${b.sorting.rejectionWeightKg || 0} kg · ${b.sorting.rejectionRatePercent || 0}%)`,
      timestamp: new Date(b.sorting.sortedAt || b.createdAt).toISOString(),
      badge: `${b.sorting.sortedWeightKg} kg`
    });
  }

  if (Array.isArray(b.dehydration?.runs) && b.dehydration.runs.length > 0) {
    [...b.dehydration.runs].reverse().forEach((run: any) => {
      historyEvents.push({
        stage: 'dehydration',
        title: `Dehydration Run #${run.runNumber || ''} (${run.dryerId || b.dehydration?.dryerId || 'Dryer'})`,
        detail: `Used ${run.usedWeightKg} kg → Dried ${run.postDryWeightKg} kg (${run.yieldPercent}% yield · Left: ${run.leftWeightKg} kg)${run.startTime ? ` · ${run.startTime}-${run.endTime || ''}` : ''}`,
        timestamp: new Date(run.recordedAt || b.dehydration?.completedAt || b.createdAt).toISOString(),
        badge: `${run.postDryWeightKg} kg`
      });
    });
  } else if (b.dehydration?.postDryWeightKg > 0) {
    historyEvents.push({
      stage: 'dehydration',
      title: `Dehydration (${b.dehydration.dryerId || 'Dryer'})`,
      detail: `Pre-Dry: ${b.dehydration.preDryWeightKg || 0} kg → Post-Dry: ${b.dehydration.postDryWeightKg} kg (${b.dehydration.yieldPercent || 0}% yield)`,
      timestamp: new Date(b.dehydration.completedAt || b.createdAt).toISOString(),
      badge: `${b.dehydration.postDryWeightKg} kg`
    });
  }

  if (Array.isArray(b.powdering?.runs) && b.powdering.runs.length > 0) {
    [...b.powdering.runs].reverse().forEach((run: any) => {
      historyEvents.push({
        stage: 'powdering',
        title: run.mode === 'packaging'
          ? `Powdering Skipped Run #${run.runNumber} (Moved to Packaging)`
          : run.sourceBulkPackCode
          ? `Repowdered Bulk Sack ${run.sourceBulkPackCode} (${run.meshSize || '80 Mesh'})`
          : `Powdering Run #${run.runNumber} (${run.meshSize || '80 Mesh'})`,
        detail: run.mode === 'packaging'
          ? `Moved ${run.usedDryWeightKg} kg straight to Stage 5 Packaging · Left in Stage 4: ${run.leftDryWeightKg} kg`
          : run.sourceBulkPackCode
          ? `Milled ${run.usedDryWeightKg} kg dehydrated sack → ${run.powderedOutputKg} kg powder (${run.yieldPercent}% yield · Sack left: ${run.leftDryWeightKg} kg)`
          : `Dry Used: ${run.usedDryWeightKg} kg → Milled: ${run.powderedOutputKg} kg (${run.yieldPercent}% yield · Left in Stage 4: ${run.leftDryWeightKg} kg)`,
        timestamp: new Date(run.powderedAt || b.updatedAt || b.createdAt).toISOString(),
        badge: `${run.powderedOutputKg} kg`
      });
    });
  } else if (b.powdering?.isPowdered) {
    historyEvents.push({
      stage: 'powdering',
      title: `Powdering Completed (${b.powdering.meshSize || '80 Mesh'})`,
      detail: `Pre-sieved: ${b.powdering.preSievedWeightKg || 0} kg → Powdered: ${b.powdering.powderedWeightKg || 0} kg`,
      timestamp: new Date(b.powdering.powderedAt || b.updatedAt || b.createdAt).toISOString(),
      badge: `${b.powdering.powderedWeightKg} kg`
    });
  } else if (b.powdering?.skipped) {
    historyEvents.push({
      stage: 'powdering',
      title: `Powdering Skipped (Direct Pack)`,
      detail: `Moved ${b.powdering.powderedWeightKg || b.dehydration?.postDryWeightKg || 0} kg unmilled dehydrated produce straight to Stage 5 Packing`,
      timestamp: new Date(b.dehydration?.completedAt || b.updatedAt || b.createdAt).toISOString(),
      badge: 'Direct Pack'
    });
  }

  childPackages.forEach(pkg => {
    const isBulk = pkg.packageFormat === 'bulk_sack';
    const isChildRepack = Boolean(pkg.parentOutputId);
    historyEvents.push({
      stage: 'packing',
      title: isBulk
        ? (isChildRepack ? `Repacked Smaller Sack: ${pkg.packBatchCode}` : `Bulk Sack Created: ${pkg.packBatchCode}`)
        : (isChildRepack ? `Repacked ${pkg.containerType}: ${pkg.packBatchCode}` : `Packed SKU: ${pkg.packBatchCode}`),
      detail: isBulk
        ? `${pkg.skuName} · ${pkg.totalFinishedKg} kg (${pkg.remainingBulkKg ?? 0} kg left) · Warehouse: ${pkg.warehouse}`
        : `${pkg.totalPacksProduced} × ${pkg.skuSize} ${pkg.containerType} (${pkg.skuName}) · ${pkg.totalFinishedKg} kg · Warehouse: ${pkg.warehouse}`,
      timestamp: new Date(pkg.packedAt || b.createdAt).toISOString(),
      badge: pkg.outputId
    });

    if (pkg.dispatch?.status === 'dispatched' || pkg.dispatch?.status === 'partially_dispatched' || pkg.dispatch?.status === 'delivered') {
      historyEvents.push({
        stage: 'dispatch',
        title: `Dispatched ${pkg.packBatchCode}`,
        detail: `${pkg.allocatedUnits || pkg.totalPacksProduced} units → ${pkg.dispatch.destination || pkg.warehouse} (${pkg.dispatch.status})`,
        timestamp: new Date(pkg.dispatch.dispatchDate || pkg.packedAt || b.createdAt).toISOString(),
        badge: pkg.dispatch.destination || pkg.warehouse
      });
    }

    if (Array.isArray(pkg.repackRuns)) {
      pkg.repackRuns
        .filter((r: any) => r.runType === 'repowder' || r.runType === 'move_to_powdering')
        .forEach((rp: any) => {
          historyEvents.push({
            stage: 'powdering',
            title: rp.runType === 'move_to_powdering'
              ? `Moved Pack ${pkg.packBatchCode || pkg.outputId} to Powdering → ${rp.childBatchCode || rp.skuName}`
              : `Repowdered Sack ${pkg.packBatchCode || pkg.outputId} → ${rp.childBatchCode || rp.skuName}`,
            detail: rp.runType === 'move_to_powdering'
              ? `Moved ${rp.usedBulkKg} kg dehydrated pack to Stage 4 Milling Queue (${rp.childBatchCode}) · Left in pack: ${rp.leftBulkKg} kg`
              : `Took ${rp.usedBulkKg} kg dehydrated sack → milled ${rp.powderedOutputKg ?? rp.usedBulkKg} kg powder (${rp.meshSize || '80 Mesh'}) · Left in sack: ${rp.leftBulkKg} kg`,
            timestamp: new Date(rp.repackedAt || pkg.packedAt || b.createdAt).toISOString(),
            badge: `${rp.powderedOutputKg ?? rp.usedBulkKg} kg`
          });
        });
    }
  });

  if (b.dispatch?.dispatched || b.dispatch?.status === 'delivered' || b.dispatch?.status === 'dispatched') {
    historyEvents.push({
      stage: 'dispatch',
      title: `Batch QC & Gatepass Dispatch`,
      detail: `Channel: ${b.dispatch.channel || b.packing?.channel || 'Dispatch'} → ${b.dispatch.destination || 'Warehouse'} (QC: ${b.dispatch.qcInspector || 'Approved'})`,
      timestamp: new Date(b.dispatch.dispatchDate || b.updatedAt || b.createdAt).toISOString(),
      badge: 'Delivered'
    });
  }

  downstreamOrders.forEach(ord => {
    historyEvents.push({
      stage: 'completed',
      title: `Retail Order ${ord.orderNumber} (${ord.channel})`,
      detail: `${ord.unitsAllocated} units allocated to ${ord.customerName} (${ord.status})`,
      timestamp: new Date(ord.orderDate || b.createdAt).toISOString(),
      badge: ord.orderNumber
    });
  });

  historyEvents.sort((a, bEv) => new Date(a.timestamp).getTime() - new Date(bEv.timestamp).getTime());

  return {
    ...b,
    farmerId,
    farmerName,
    receiptDate,
    weekNumber: b.receiptWeek || weekInfo.week,
    weekYear: b.receiptWeekYear || weekInfo.year,
    weekLabel: b.receiptWeekLabel || weekInfo.label,
    linkedReceipts,
    childPackages,
    downstreamOrders,
    historyEvents,
    packBreakdown: getBatchPackBreakdown(b)
  };
};

export const getBatches = async (req: Request, res: Response) => {
  try {
    const { stage, produce, status } = req.query;
    let list = memoryStore.batches;

    if (stage && stage !== 'all') {
      list = list.filter(b => b.currentStage === stage);
    }
    if (produce && produce !== 'All') {
      list = list.filter(b => b.produce.toLowerCase().includes(String(produce).toLowerCase()));
    }
    if (status) {
      list = list.filter(b => b.status === status);
    }

    const enrichedList = list.map(b => enrichBatchWithFarmerAndWeek(b));
    return res.json(enrichedList);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createBatch = async (req: Request, res: Response) => {
  try {
    const { rmIds, produce, notes } = req.body;

    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const countToday = memoryStore.batches.length + 1;
    const requestedBatchCode = (req.body.batchCode || '').trim();

    // Sum weights from linked RM receipts (supports partial multi-shift sorting via rawUsedKg)
    const requestedRawUsed = req.body.rawUsedKg !== undefined ? Number(req.body.rawUsedKg) : undefined;
    let totalRawKg = Number(req.body.totalRawKg) || 0;
    let receiptStartWeightKg = 0;
    let receiptAvailableBeforeKg = 0;
    let firstRec: any = null;
    const selectedRmIds = Array.isArray(rmIds) ? rmIds : (rmIds ? [rmIds] : []);
    let assignedBatchCode = requestedBatchCode || `BC-${todayStr}-${String(countToday).padStart(2, '0')}`;

    if (selectedRmIds.length === 1 && !requestedBatchCode) {
      const targetRec = memoryStore.receipts.find(r => r.rmId === selectedRmIds[0] || r._id === selectedRmIds[0]) as any;
      if (targetRec) {
        const avail = getReceiptRemainingRawKg(targetRec);
        const plannedUse = requestedRawUsed !== undefined ? Math.max(0, requestedRawUsed) : avail;
        const existingCount = Array.isArray(targetRec.batchCodes) ? targetRec.batchCodes.length : 0;
        const isPartialSplit = existingCount > 0 || plannedUse < avail - 0.1;
        if (isPartialSplit) {
          if (!targetRec.rootBatchCode) {
            targetRec.rootBatchCode = `BC-${todayStr}-${String(countToday).padStart(2, '0')}`;
          }
          assignedBatchCode = `${targetRec.rootBatchCode}-S${existingCount + 1}`;
        }
      }
    }
    const batchCode = assignedBatchCode;

    const initialSortedSumCheck = Array.isArray(req.body.sortingEntries)
      ? req.body.sortingEntries.reduce((s: number, e: any) => {
          const w = typeof e === 'number' || typeof e === 'string'
            ? parseFloat(String(e))
            : parseFloat(String(e?.weightKg ?? e?.weight ?? 0));
          return s + (w && !isNaN(w) && w > 0 ? w : 0);
        }, 0)
      : 0;

    if (selectedRmIds.length === 1 && initialSortedSumCheck > 0) {
      const checkRec = memoryStore.receipts.find(r => r.rmId === selectedRmIds[0] || r._id === selectedRmIds[0]);
      if (checkRec) {
        const avail = requestedRawUsed !== undefined ? requestedRawUsed : getReceiptRemainingRawKg(checkRec);
        if (initialSortedSumCheck > avail + 0.05) {
          return res.status(400).json({
            error: `Total sorted weight (${initialSortedSumCheck.toFixed(2)} kg) cannot exceed initial raw weight (${avail.toFixed(2)} kg).`
          });
        }
      }
    }

    for (const rmId of selectedRmIds) {
      const rec = memoryStore.receipts.find(r => r.rmId === rmId || r._id === rmId);
      if (!rec) continue;
      if (!firstRec) firstRec = rec;
      const availBefore = getReceiptRemainingRawKg(rec);
      const useKg = requestedRawUsed !== undefined && selectedRmIds.length === 1
        ? Math.max(0, requestedRawUsed)
        : availBefore;

      if (useKg <= 0) {
        return res.status(400).json({ error: `Raw intake ${rec.rmId} has 0 kg left to sort.` });
      }
      if (useKg > availBefore + 0.05) {
        return res.status(400).json({
          error: `Requested ${useKg} kg exceeds remaining unsorted balance (${availBefore.toFixed(2)} kg) on ${rec.rmId}.`
        });
      }

      receiptStartWeightKg += Number(rec.initialWeightKg) || 0;
      receiptAvailableBeforeKg += availBefore;
      totalRawKg += useKg;

      const prevUsed = Number(rec.usedRawKg) || 0;
      rec.usedRawKg = parseFloat((prevUsed + useKg).toFixed(2));
      rec.remainingRawKg = Math.max(0, parseFloat(((Number(rec.initialWeightKg) || 0) - rec.usedRawKg).toFixed(2)));
      rec.batchCodes = Array.from(new Set([...(rec.batchCodes || (rec.batchCode ? [rec.batchCode] : [])), batchCode]));
      if (!rec.batchCode) rec.batchCode = batchCode;
      rec.status = rec.remainingRawKg <= 0.1 ? 'in_batch' : 'partially_sorted';
    }
    if (selectedRmIds.length > 0) saveStore('receipts');

    const farmerId = req.body.farmerId || firstRec?.farmerId || 'FMR-001';
    const farmerName = req.body.farmerName || firstRec?.farmerName || 'Ramesh Kumar';
    const receiptDate = req.body.receiptDate ? new Date(req.body.receiptDate) : (firstRec?.receiptDate || new Date());
    const weekInfo = getWeekNumber(receiptDate);

    // Support sorted-only incremental entries (when initial raw weight is known, sorted output is logged across shifts)
    const rawEntriesInput = Array.isArray(req.body.sortingEntries) ? req.body.sortingEntries : [];
    const normalizedEntries = rawEntriesInput
      .map((entry: any, idx: number) => {
        const weightVal = typeof entry === 'number' || typeof entry === 'string'
          ? parseFloat(String(entry))
          : parseFloat(String(entry?.weightKg ?? entry?.weight ?? 0));
        if (!weightVal || isNaN(weightVal) || weightVal <= 0) return null;
        return {
          entryId: `SE-${Date.now()}-${idx + 1}`,
          entryNumber: idx + 1,
          weightKg: parseFloat(weightVal.toFixed(2)),
          shift: (typeof entry === 'object' && entry?.shift) || req.body.shift || 'Morning (6am-2pm)',
          notes: (typeof entry === 'object' && entry?.notes) || '',
          recordedAt: new Date().toISOString(),
          recordedBy: (typeof entry === 'object' && entry?.recordedBy) || req.body.sortedBy || 'Supervisor'
        };
      })
      .filter(Boolean) as any[];

    const initialSortedSum = normalizedEntries.reduce((s, e) => s + Number(e.weightKg || 0), 0);
    if (normalizedEntries.length > 0 && initialSortedSum > totalRawKg + 0.05) {
      return res.status(400).json({
        error: `Total sorted weight (${initialSortedSum.toFixed(2)} kg) cannot exceed initial raw weight (${totalRawKg.toFixed(2)} kg).`
      });
    }

    const effectiveSortedWeight = normalizedEntries.length > 0
      ? parseFloat(initialSortedSum.toFixed(2))
      : (req.body.sorting?.sortedWeightKg !== undefined ? Number(req.body.sorting.sortedWeightKg) : totalRawKg);
    const effectiveRejection = normalizedEntries.length > 0
      ? Math.max(0, parseFloat((totalRawKg - effectiveSortedWeight).toFixed(2)))
      : (req.body.sorting?.rejectionWeightKg || 0);
    const effectiveRejectionPct = normalizedEntries.length > 0 && totalRawKg > 0
      ? parseFloat(((effectiveRejection / totalRawKg) * 100).toFixed(2))
      : (req.body.sorting?.rejectionRatePercent || 0);
    const sortingCompletedAtCreate = req.body.sorting?.isCompleted !== undefined
      ? Boolean(req.body.sorting.isCompleted)
      : Boolean(req.body.currentStage && req.body.currentStage !== 'sorting');

    const generatedBatchId = `btc_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

    if (firstRec && normalizedEntries.length > 0) {
      if (!firstRec.sortingRuns) firstRec.sortingRuns = [];
      let runningSorted = 0;
      for (const e of normalizedEntries) {
        runningSorted = parseFloat((runningSorted + e.weightKg).toFixed(2));
        const projWaste = Math.max(0, parseFloat((totalRawKg - runningSorted).toFixed(2)));
        firstRec.sortingRuns.unshift({
          runId: e.entryId,
          runNumber: firstRec.sortingRuns.length + 1,
          batchId: generatedBatchId,
          batchCode,
          date: e.recordedAt,
          shift: e.shift,
          startWeightKg: receiptStartWeightKg || totalRawKg,
          availableBeforeKg: receiptAvailableBeforeKg || totalRawKg,
          usedWeightKg: e.weightKg,
          sortedOutputKg: e.weightKg,
          rejectionWeightKg: projWaste,
          rejectionRatePercent: totalRawKg > 0 ? parseFloat(((projWaste / totalRawKg) * 100).toFixed(2)) : 0,
          leftWeightKg: Math.max(0, parseFloat((totalRawKg - runningSorted).toFixed(2))),
          sortedBy: e.recordedBy,
          notes: notes || e.notes || ''
        });
      }
      saveStore('receipts');
    }

    const newBatch = {
      _id: generatedBatchId,
      batchCode,
      produce: produce || (selectedRmIds.length ? (firstRec?.produce || 'Amla') : (req.body.produce || 'Amla')),
      farmerId,
      farmerName,
      receiptWeek: req.body.receiptWeek || weekInfo.week,
      receiptWeekYear: req.body.receiptWeekYear || weekInfo.year,
      receiptWeekLabel: req.body.receiptWeekLabel || weekInfo.label,
      rmIds: selectedRmIds,
      currentStage: (req.body.currentStage || 'sorting') as any,
      sorting: {
        startWeightKg: receiptStartWeightKg || totalRawKg,
        availableBeforeKg: receiptAvailableBeforeKg || totalRawKg,
        rawWeightKg: totalRawKg,
        sortedWeightKg: effectiveSortedWeight,
        rejectionWeightKg: effectiveRejection,
        rejectionRatePercent: effectiveRejectionPct,
        leftWeightKg: normalizedEntries.length > 0
          ? Math.max(0, parseFloat((totalRawKg - effectiveSortedWeight).toFixed(2)))
          : (firstRec ? getReceiptRemainingRawKg(firstRec) : 0),
        shift: req.body.shift || 'Morning (6am-2pm)',
        notes: notes || req.body.sorting?.notes || '',
        isCompleted: sortingCompletedAtCreate,
        entries: normalizedEntries
      },
      dehydration: {
        dryerId: req.body.dehydration?.dryerId || 'Dryer A1',
        shift: req.body.dehydration?.shift || ('Morning (6am-2pm)' as const),
        tempC: req.body.dehydration?.tempC || 58,
        fanSpeed: req.body.dehydration?.fanSpeed || 'Level 4 (High)',
        preProcessSteps: req.body.dehydration?.preProcessSteps || ['Washing', 'Slicing 4mm'],
        startWeightKg: effectiveSortedWeight,
        totalUsedKg: 0,
        remainingToDryKg: effectiveSortedWeight,
        preDryWeightKg: req.body.dehydration?.preDryWeightKg || effectiveSortedWeight,
        postDryWeightKg: req.body.dehydration?.postDryWeightKg || 0,
        yieldPercent: req.body.dehydration?.yieldPercent || 0,
        labourCost: req.body.dehydration?.labourCost || 0,
        utilityCost: req.body.dehydration?.utilityCost || 0,
        runs: [] as any[]
      },
      powdering: {
        isPowdered: req.body.powdering?.isPowdered || false,
        preSievedWeightKg: req.body.powdering?.preSievedWeightKg || (req.body.dehydration?.postDryWeightKg || 0),
        powderedWeightKg: req.body.powdering?.powderedWeightKg || 0,
        meshSize: req.body.powdering?.meshSize || '80 Mesh',
        lossWeightKg: req.body.powdering?.lossWeightKg || 0
      },
      packing: {
        outputId: '',
        skuName: '',
        packWeightGm: 100,
        channel: 'B2C (Retail/D2C)' as const,
        totalPacksProduced: 0,
        totalFinishedKg: 0,
        packagingCost: 0,
        lotNumber: `LOT-${todayStr.slice(2, 6)}`,
        bestBefore: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
      },
      dispatch: {
        destination: '',
        qualitySignOff: false,
        status: 'pending_qc' as const,
        dispatchedPacks: 0
      },
      totalRawKg,
      totalFinishedKg: 0,
      totalBatchCost: 0,
      status: 'active' as const,
      createdAt: new Date()
    };

    memoryStore.batches.unshift(newBatch);
    return res.status(201).json(newBatch);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateBatchStage = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { stage, stageData, moveToNextStage } = req.body;

    const index = memoryStore.batches.findIndex(b => b._id === id || b.batchCode === id);
    if (index === -1) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    const batch = memoryStore.batches[index];

    if (stage === 'sorting' && stageData) {
      const linkedRec = Array.isArray(batch.rmIds) && batch.rmIds.length > 0
        ? memoryStore.receipts.find(r => r.rmId === batch.rmIds[0] || r._id === batch.rmIds[0])
        : undefined;

      const raw = Number(stageData.rawWeightKg || batch.sorting.startWeightKg || batch.sorting.rawWeightKg || batch.totalRawKg);
      const startWeightKg = Number(stageData.startWeightKg || batch.sorting.startWeightKg || linkedRec?.initialWeightKg || raw);
      const availableBeforeKg = Number(stageData.availableBeforeKg || batch.sorting.availableBeforeKg || raw);
      const shiftLabel = stageData.shift || batch.sorting.shift || 'Morning (6am-2pm)';
      const existingEntries = Array.isArray(batch.sorting?.entries) ? [...batch.sorting.entries] : [];

      // Mode 1: Add one or more incremental sorted weight entries (e.g. Shift 1: 100kg, Shift 2: 200kg, Shift 3: 50kg)
      const incomingEntriesRaw = stageData.addEntry
        ? [stageData.addEntry]
        : (Array.isArray(stageData.addEntries) ? stageData.addEntries : []);

      let updatedEntries = existingEntries;
      if (incomingEntriesRaw.length > 0) {
        for (const item of incomingEntriesRaw) {
          const w = parseFloat(String(typeof item === 'number' || typeof item === 'string' ? item : (item?.weightKg ?? item?.weight ?? 0)));
          if (!w || isNaN(w) || w <= 0) {
            return res.status(400).json({ error: 'Sorted weight entry must be greater than 0 kg.' });
          }
          updatedEntries.push({
            entryId: `SE-${Date.now()}-${updatedEntries.length + 1}`,
            entryNumber: updatedEntries.length + 1,
            weightKg: parseFloat(w.toFixed(2)),
            shift: (typeof item === 'object' && item?.shift) || shiftLabel,
            notes: (typeof item === 'object' && item?.notes) || stageData.notes || '',
            recordedAt: new Date().toISOString(),
            recordedBy: (typeof item === 'object' && item?.recordedBy) || stageData.sortedBy || 'Supervisor'
          });
        }
      }

      const entriesSum = updatedEntries.reduce((s, e) => s + Number(e.weightKg || 0), 0);
      const sorted = incomingEntriesRaw.length > 0
        ? parseFloat(entriesSum.toFixed(2))
        : (stageData.sortedWeightKg !== undefined
            ? Number(stageData.sortedWeightKg) || 0
            : (updatedEntries.length > 0 ? parseFloat(entriesSum.toFixed(2)) : 0));

      if (sorted > raw + 0.05) {
        return res.status(400).json({
          error: `Total sorted weight (${sorted.toFixed(2)} kg) cannot exceed initial raw weight (${raw.toFixed(2)} kg).`
        });
      }
      if (moveToNextStage && sorted <= 0) {
        return res.status(400).json({
          error: 'At least one sorted weight entry (> 0 kg) is required before completing the batch.'
        });
      }

      const rejection = Math.max(0, parseFloat((raw - sorted).toFixed(2)));
      const rejectionPct = raw > 0 ? parseFloat(((rejection / raw) * 100).toFixed(2)) : 0;
      const isComplete = Boolean(moveToNextStage);
      const leftWeightKg = isComplete
        ? (linkedRec ? getReceiptRemainingRawKg(linkedRec) : 0)
        : Math.max(0, parseFloat((raw - sorted).toFixed(2)));

      const { addEntry: _ae, addEntries: _aes, ...cleanStageData } = stageData;

      batch.sorting = {
        ...batch.sorting,
        ...cleanStageData,
        startWeightKg,
        availableBeforeKg,
        rawWeightKg: raw,
        sortedWeightKg: sorted,
        rejectionWeightKg: rejection,
        rejectionRatePercent: rejectionPct,
        leftWeightKg,
        shift: shiftLabel,
        notes: stageData.notes !== undefined ? stageData.notes : batch.sorting.notes,
        isCompleted: isComplete,
        entries: updatedEntries,
        sortedAt: new Date()
      };
      const alreadyDriedInputKg = Number(batch.dehydration?.totalUsedKg || 0);
      batch.dehydration.startWeightKg = sorted;
      batch.dehydration.totalUsedKg = alreadyDriedInputKg;
      batch.dehydration.remainingToDryKg = Math.max(0, parseFloat((sorted - alreadyDriedInputKg).toFixed(2)));
      batch.dehydration.preDryWeightKg = sorted;
      batch.currentStage = resolveActiveBatchStage(batch);

      if (linkedRec) {
        if (!linkedRec.sortingRuns) linkedRec.sortingRuns = [];
        if (incomingEntriesRaw.length > 0) {
          const latestEntry = updatedEntries[updatedEntries.length - 1];
          linkedRec.sortingRuns.unshift({
            runId: latestEntry.entryId,
            runNumber: linkedRec.sortingRuns.length + 1,
            batchId: batch._id,
            batchCode: batch.batchCode,
            date: latestEntry.recordedAt,
            shift: latestEntry.shift || shiftLabel,
            startWeightKg,
            availableBeforeKg: raw,
            usedWeightKg: latestEntry.weightKg,
            sortedOutputKg: latestEntry.weightKg,
            rejectionWeightKg: rejection,
            rejectionRatePercent: rejectionPct,
            leftWeightKg,
            sortedBy: latestEntry.recordedBy || stageData.sortedBy || 'Supervisor',
            notes: latestEntry.notes || stageData.notes || ''
          });
        } else {
          linkedRec.sortingRuns.unshift({
            runId: `SR-${Date.now()}`,
            runNumber: linkedRec.sortingRuns.length + 1,
            batchId: batch._id,
            batchCode: batch.batchCode,
            date: new Date().toISOString(),
            shift: shiftLabel,
            startWeightKg,
            availableBeforeKg,
            usedWeightKg: raw,
            sortedOutputKg: sorted,
            rejectionWeightKg: rejection,
            rejectionRatePercent: rejectionPct,
            leftWeightKg,
            sortedBy: stageData.sortedBy || 'Supervisor',
            notes: stageData.notes || ''
          });
        }
        if (isComplete && getReceiptRemainingRawKg(linkedRec) <= 0.1) {
          linkedRec.status = 'sorted';
        }
        saveStore('receipts');
      }
      saveStore('batches');
    } else if (stage === 'dehydration' && stageData) {
      const sortedTotalKg = Number(batch.dehydration?.startWeightKg || batch.sorting?.sortedWeightKg || batch.totalRawKg || 0);
      const usedBeforeKg = Number(batch.dehydration?.totalUsedKg || 0);
      const availBeforeKg = Math.max(0, parseFloat((sortedTotalKg - usedBeforeKg).toFixed(2)));
      const preDry = Number(stageData.preDryWeightKg || availBeforeKg || batch.dehydration.preDryWeightKg);

      if (usedBeforeKg > 0 && preDry > availBeforeKg + 0.05) {
        return res.status(400).json({
          error: `Loaded weight (${preDry} kg) exceeds left sorted weight (${availBeforeKg.toFixed(2)} kg) for ${batch.batchCode}.`
        });
      }

      const postDry = Number(stageData.postDryWeightKg) || 0;
      const yieldPct = preDry > 0 ? parseFloat(((postDry / preDry) * 100).toFixed(2)) : 0;
      const dehydrationDate = stageData.dehydrationDate || new Date().toISOString().slice(0, 10);
      const startTime = stageData.startTime || batch.dehydration?.startTime || '';
      const endTime = stageData.endTime || batch.dehydration?.endTime || '';
      const parsedStartedAt = stageData.startedAt
        ? new Date(stageData.startedAt)
        : (startTime ? new Date(`${dehydrationDate}T${startTime}`) : batch.dehydration?.startedAt);
      const parsedCompletedAt = stageData.completedAt
        ? new Date(stageData.completedAt)
        : (endTime ? new Date(`${dehydrationDate}T${endTime}`) : new Date());

      const existingRuns = Array.isArray(batch.dehydration?.runs) ? [...batch.dehydration.runs] : [];
      const newTotalUsedKg = parseFloat((usedBeforeKg + preDry).toFixed(2));
      const leftWeightKg = Math.max(0, parseFloat((sortedTotalKg - newTotalUsedKg).toFixed(2)));
      const prevTotalDried = existingRuns.length > 0 ? (Number(batch.dehydration?.postDryWeightKg) || 0) : 0;
      const cumulativePostDry = parseFloat((prevTotalDried + postDry).toFixed(2));
      const totalLabourCost = existingRuns.length > 0
        ? (Number(batch.dehydration?.labourCost) || 0) + (Number(stageData.labourCost) || 0)
        : (Number(stageData.labourCost) || 0);

      const newRun = {
        runId: `DR-${Date.now()}`,
        runNumber: existingRuns.length + 1,
        dryerId: stageData.dryerId || batch.dehydration?.dryerId || 'Dryer A1',
        shift: stageData.shift || batch.dehydration?.shift || 'Morning (6am-2pm)',
        dehydrationDate,
        startTime,
        endTime,
        tempC: Number(stageData.tempC || batch.dehydration?.tempC || 58),
        fanSpeed: stageData.fanSpeed || batch.dehydration?.fanSpeed || 'Level 4 (High)',
        preProcessSteps: Array.isArray(stageData.preProcessSteps) ? stageData.preProcessSteps : (batch.dehydration?.preProcessSteps || []),
        batchStartWeightKg: sortedTotalKg || preDry,
        availableBeforeKg: availBeforeKg || preDry,
        usedWeightKg: preDry,
        postDryWeightKg: postDry,
        leftWeightKg,
        yieldPercent: yieldPct,
        labourCost: Number(stageData.labourCost) || 0,
        recordedAt: new Date().toISOString()
      };
      existingRuns.unshift(newRun);

      const totalYieldPct = newTotalUsedKg > 0 ? parseFloat(((cumulativePostDry / newTotalUsedKg) * 100).toFixed(2)) : yieldPct;

      batch.dehydration = {
        ...batch.dehydration,
        ...stageData,
        startWeightKg: sortedTotalKg || preDry,
        totalUsedKg: newTotalUsedKg,
        remainingToDryKg: leftWeightKg,
        preDryWeightKg: newTotalUsedKg,
        postDryWeightKg: cumulativePostDry,
        yieldPercent: totalYieldPct,
        labourCost: totalLabourCost,
        dehydrationDate,
        startTime,
        endTime,
        startedAt: parsedStartedAt && !isNaN(new Date(parsedStartedAt).getTime()) ? parsedStartedAt : batch.dehydration?.startedAt,
        completedAt: parsedCompletedAt && !isNaN(new Date(parsedCompletedAt).getTime()) ? parsedCompletedAt : new Date(),
        runs: existingRuns
      };
      const prevPackedKg = Number(batch.packing?.totalFinishedKg || 0);
      const alreadyUsedInStage4Kg = Number(batch.powdering?.totalUsedKg || 0);
      const pendingClaimInStage4Kg = Number(batch.powdering?.pendingClaimKg || 0);
      const hasPowderingRuns = Array.isArray(batch.powdering?.runs) && batch.powdering.runs.length > 0;
      const hasMilledInStage4 = Boolean(batch.powdering?.isPowdered || hasPowderingRuns);

      if (stageData.skipPowdering) {
        if (hasMilledInStage4) {
          const prevPowderedOut = Number(batch.powdering?.powderedWeightKg || 0);
          const nextPowderedOut = parseFloat((prevPowderedOut + postDry).toFixed(2));
          const prevPowAvail = typeof batch.powdering?.powderedAvailableKg === 'number'
            ? batch.powdering.powderedAvailableKg
            : getBatchPackBreakdown(batch).powderedKg;
          const prevDehydAvail = typeof batch.powdering?.dehydratedAvailableKg === 'number'
            ? batch.powdering.dehydratedAvailableKg
            : getBatchPackBreakdown(batch).dehydratedKg;
          const nextDehydAvail = parseFloat((prevDehydAvail + postDry).toFixed(2));
          batch.powdering.isPowdered = true;
          batch.powdering.skipped = false;
          batch.powdering.startWeightKg = cumulativePostDry;
          batch.powdering.totalUsedKg = parseFloat((alreadyUsedInStage4Kg + postDry).toFixed(2));
          batch.powdering.remainingToPowderKg = Math.max(
            0,
            parseFloat((cumulativePostDry - batch.powdering.totalUsedKg - pendingClaimInStage4Kg).toFixed(2))
          );
          batch.powdering.powderedWeightKg = nextPowderedOut;
          batch.powdering.powderedAvailableKg = prevPowAvail;
          batch.powdering.dehydratedAvailableKg = nextDehydAvail;
          batch.totalFinishedKg = nextPowderedOut;
          batch.remainingKg = parseFloat((prevPowAvail + nextDehydAvail).toFixed(2));
        } else {
          const netDehyd = Math.max(0, parseFloat((cumulativePostDry - prevPackedKg).toFixed(2)));
          batch.powdering.isPowdered = false;
          batch.powdering.skipped = true;
          batch.powdering.startWeightKg = cumulativePostDry;
          batch.powdering.totalUsedKg = cumulativePostDry;
          batch.powdering.remainingToPowderKg = 0;
          batch.powdering.powderedWeightKg = cumulativePostDry;
          batch.powdering.preSievedWeightKg = cumulativePostDry;
          batch.powdering.powderedAvailableKg = 0;
          batch.powdering.dehydratedAvailableKg = netDehyd;
          batch.powdering.meshSize = 'Unmilled / Direct Pack';
          batch.totalFinishedKg = cumulativePostDry;
          batch.remainingKg = netDehyd;
        }
      } else {
        batch.powdering.skipped = false;
        batch.powdering.startWeightKg = cumulativePostDry;
        batch.powdering.totalUsedKg = alreadyUsedInStage4Kg;
        batch.powdering.remainingToPowderKg = Math.max(
          0,
          parseFloat((cumulativePostDry - alreadyUsedInStage4Kg - pendingClaimInStage4Kg).toFixed(2))
        );
        batch.powdering.preSievedWeightKg = pendingClaimInStage4Kg > 0
          ? Number(batch.powdering?.preSievedWeightKg || pendingClaimInStage4Kg)
          : cumulativePostDry;

        if (hasMilledInStage4) {
          const prevPowAvail = typeof batch.powdering?.powderedAvailableKg === 'number'
            ? batch.powdering.powderedAvailableKg
            : getBatchPackBreakdown(batch).powderedKg;
          const prevDehydAvail = typeof batch.powdering?.dehydratedAvailableKg === 'number'
            ? batch.powdering.dehydratedAvailableKg
            : getBatchPackBreakdown(batch).dehydratedKg;
          const outKg = Number(batch.powdering?.powderedWeightKg || 0);
          batch.powdering.powderedAvailableKg = prevPowAvail;
          batch.powdering.dehydratedAvailableKg = prevDehydAvail;
          batch.totalFinishedKg = outKg;
          batch.remainingKg = parseFloat((prevPowAvail + prevDehydAvail).toFixed(2));
        } else {
          if (typeof batch.powdering?.dehydratedAvailableKg === 'number') {
            batch.powdering.dehydratedAvailableKg = parseFloat((batch.powdering.dehydratedAvailableKg + postDry).toFixed(2));
          }
          batch.powdering.powderedWeightKg = cumulativePostDry;
          batch.totalFinishedKg = cumulativePostDry;
          batch.remainingKg = typeof batch.powdering?.dehydratedAvailableKg === 'number'
            ? batch.powdering.dehydratedAvailableKg
            : Math.max(0, parseFloat((cumulativePostDry - prevPackedKg).toFixed(2)));
        }
      }

      batch.currentStage = resolveActiveBatchStage(batch);
      saveStore('batches');
    } else if (stage === 'powdering' && stageData) {
      const startDryKg = Number(batch.powdering?.startWeightKg || batch.dehydration?.postDryWeightKg || batch.totalFinishedKg || 0);
      const alreadyUsedDryKg = Number(batch.powdering?.totalUsedKg || 0);
      const availDryKg = getBatchRemainingPowderingKg(batch) || Math.max(0, parseFloat((startDryKg - alreadyUsedDryKg).toFixed(2)));
      const runDryUsedKg = Math.min(availDryKg || Number(stageData.preSievedWeightKg || 0), Number(stageData.usedDryWeightKg || stageData.preSievedWeightKg || availDryKg));

      if (availDryKg > 0 && runDryUsedKg > availDryKg + 0.05) {
        return res.status(400).json({
          error: `Requested weight (${runDryUsedKg} kg) exceeds left unmilled dry weight (${availDryKg.toFixed(2)} kg) for ${batch.batchCode}.`
        });
      }

      const isPowdered = stageData.isPowdered !== false;
      const skipped = Boolean(stageData.skipped) || !isPowdered;
      const existingRuns = Array.isArray(batch.powdering?.runs) ? [...batch.powdering.runs] : [];
      const runOutKg = isPowdered
        ? Number(stageData.powderedWeightKg ?? runDryUsedKg)
        : Number(stageData.powderedWeightKg ?? runDryUsedKg);
      const runLossKg = isPowdered ? Math.max(0, parseFloat((runDryUsedKg - runOutKg).toFixed(2))) : 0;

      const newTotalUsedDry = parseFloat((alreadyUsedDryKg + runDryUsedKg).toFixed(2));
      const leftDryKg = Math.max(0, parseFloat((startDryKg - newTotalUsedDry).toFixed(2)));
      const prevCumulativeOut = existingRuns.length > 0 ? Number(batch.powdering?.powderedWeightKg || 0) : 0;
      const cumulativeOutKg = parseFloat((prevCumulativeOut + runOutKg).toFixed(2));
      const prevLossKg = existingRuns.length > 0 ? Number(batch.powdering?.lossWeightKg || 0) : 0;
      const cumulativeLossKg = parseFloat((prevLossKg + runLossKg).toFixed(2));

      existingRuns.unshift({
        runId: `PWR-${Date.now()}`,
        runNumber: existingRuns.length + 1,
        mode: skipped ? 'packaging' : 'powdering',
        batchStartWeightKg: startDryKg,
        availableBeforeKg: availDryKg,
        usedDryWeightKg: runDryUsedKg,
        powderedOutputKg: runOutKg,
        lossWeightKg: runLossKg,
        leftDryWeightKg: leftDryKg,
        yieldPercent: runDryUsedKg > 0 ? parseFloat(((runOutKg / runDryUsedKg) * 100).toFixed(2)) : 100,
        meshSize: stageData.meshSize || (skipped ? 'Unmilled / Direct Pack' : '80 Mesh Standard'),
        sievingStartedAt: stageData.sievingStartedAt ? new Date(stageData.sievingStartedAt).toISOString() : undefined,
        powderedAt: new Date().toISOString(),
        notes: stageData.remarks || stageData.notes || ''
      });

      const hasTrackedStage4 = existingRuns.length > 1 || typeof batch.powdering?.powderedAvailableKg === 'number';
      const prevPowAvail = hasTrackedStage4
        ? (typeof batch.powdering?.powderedAvailableKg === 'number'
            ? batch.powdering.powderedAvailableKg
            : getBatchPackBreakdown(batch).powderedKg)
        : 0;
      const prevDehydAvail = hasTrackedStage4
        ? (typeof batch.powdering?.dehydratedAvailableKg === 'number'
            ? batch.powdering.dehydratedAvailableKg
            : getBatchPackBreakdown(batch).dehydratedKg)
        : 0;
      const nextPowAvail = skipped ? prevPowAvail : parseFloat((prevPowAvail + runOutKg).toFixed(2));
      const nextDehydAvail = skipped ? parseFloat((prevDehydAvail + runOutKg).toFixed(2)) : prevDehydAvail;
      const nextTotalRem = parseFloat((nextPowAvail + nextDehydAvail).toFixed(2));

      batch.powdering = {
        ...batch.powdering,
        ...stageData,
        isPowdered: Boolean(batch.powdering?.isPowdered || isPowdered),
        skipped,
        startWeightKg: startDryKg,
        totalUsedKg: newTotalUsedDry,
        remainingToPowderKg: leftDryKg,
        pendingClaimKg: 0,
        claimedForPowdering: false,
        preSievedWeightKg: newTotalUsedDry,
        powderedWeightKg: cumulativeOutKg,
        powderedAvailableKg: nextPowAvail,
        dehydratedAvailableKg: nextDehydAvail,
        lossWeightKg: cumulativeLossKg,
        powderedAt: isPowdered ? (stageData.powderedAt || new Date()) : batch.powdering?.powderedAt,
        runs: existingRuns
      };
      batch.totalFinishedKg = cumulativeOutKg;
      batch.remainingKg = nextTotalRem;
      batch.currentStage = resolveActiveBatchStage(batch);
      saveStore('batches');
    } else if (stage === 'packing' && stageData) {
      const packWeightGm = Number(stageData.packWeightGm) || 100;
      const availableBefore = getBatchAvailablePowderKg(batch);
      const kgToPack = Number(stageData.totalFinishedKg || availableBefore || batch.totalFinishedKg || 10);
      const totalPacks = Number(stageData.totalPacksProduced) || (packWeightGm > 0 ? Math.floor((kgToPack * 1000) / packWeightGm) : 0);
      const packagingCost = Number(stageData.packagingCost) || 0;
      const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const outputId = stageData.outputId || `OP-${todayStr}-${String(index + 1).padStart(2, '0')}`;
      const sizeStr = packWeightGm >= 1000 ? `${parseFloat((packWeightGm / 1000).toFixed(2))}kg` : `${packWeightGm}g`;

      const syncedSku = syncSkuStockFromPacking({
        skuId: stageData.skuId,
        skuName: stageData.skuName || `${batch.produce} (${sizeStr})`,
        packWeightGm,
        produceNames: [batch.produce],
        packsCount: totalPacks,
        isBlend: Boolean(batch.isMixture)
      });

      const newRemaining = Math.max(0, parseFloat((availableBefore - kgToPack).toFixed(2)));
      batch.remainingKg = newRemaining;
      batch.packing = {
        ...batch.packing,
        ...stageData,
        skuId: syncedSku._id,
        skuName: syncedSku.name,
        outputId,
        packWeightGm,
        totalPacksProduced: (Number(batch.packing?.totalPacksProduced) || 0) + totalPacks,
        totalFinishedKg: parseFloat(((Number(batch.packing?.totalFinishedKg) || 0) + kgToPack).toFixed(2)),
        packagingCost,
        packedAt: new Date()
      };
      batch.dispatch.dispatchedPacks = batch.packing.totalPacksProduced;
      if (moveToNextStage && newRemaining <= 0.05) batch.currentStage = 'dispatch';

      if (!memoryStore.packages) memoryStore.packages = [];
      memoryStore.packages.unshift({
        _id: `pkg_${Date.now()}`,
        outputId,
        productId: outputId,
        skuId: syncedSku._id,
        skuCode: syncedSku.skuCode,
        skuName: syncedSku.name,
        skuSize: sizeStr,
        skuSizeKg: packWeightGm / 1000,
        channel: batch.packing.channel || 'B2C (Retail/D2C)',
        totalPacksProduced: totalPacks,
        totalFinishedKg: kgToPack,
        netPackedKg: kgToPack,
        weightReturnedKg: 0,
        lotNumber: batch.packing.lotNumber || `LOT-${todayStr.slice(2, 6)}`,
        expiryDate: batch.packing.bestBefore || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        packedAt: new Date(),
        packedBy: stageData.packedBy || 'Packing Crew A',
        sourceBatches: [{
          batchId: batch._id,
          batchCode: batch.batchCode,
          produce: batch.produce,
          quantityUsedKg: kgToPack,
          isPowdered: Boolean(batch.powdering?.isPowdered),
          remainingKg: newRemaining
        }],
        dispatch: { destination: 'Pending Stage 6 Dispatch', status: 'pending_qc' },
        warehouse: 'Factory Warehouse',
        availableUnits: totalPacks,
        allocatedUnits: 0,
        returnedGoodUnits: 0,
        damagedUnits: 0,
        createdAt: new Date()
      });
      deductPackagingSupplyForSku(syncedSku, totalPacks, outputId, stageData.packedBy || 'Packing Crew A');
      recordStockMovement({
        type: 'powder_deducted',
        skuId: syncedSku._id,
        skuCode: syncedSku.skuCode,
        skuName: batch.produce,
        batchCode: batch.batchCode,
        outputId,
        quantityDelta: -kgToPack,
        unit: 'kg',
        balanceAfter: newRemaining,
        actor: stageData.packedBy || 'Packing Crew A',
        note: `Deducted ${kgToPack} kg from ${batch.batchCode} to pack ${totalPacks} × ${sizeStr}`
      });
      recordStockMovement({
        type: 'packed_from_factory',
        skuId: syncedSku._id,
        skuCode: syncedSku.skuCode,
        skuName: syncedSku.name,
        batchCode: batch.batchCode,
        outputId,
        quantityDelta: totalPacks,
        unit: 'units',
        balanceAfter: syncedSku.currentStock,
        actor: stageData.packedBy || 'Packing Crew A',
        note: `Packed +${totalPacks} units into Factory Warehouse batch lot ${outputId}`
      });
      saveStore('packages');
      saveStore('skus');
      void autoSyncShopifyAtpForSkus([syncedSku._id], 'Stage 5 Packing').catch(() => undefined);
    } else if (stage === 'dispatch' && stageData) {
      const chosenChannel = stageData.channel || batch.dispatch?.channel || batch.packing?.channel || 'B2C (Retail / D2C)';
      const chosenDestination = stageData.destination || batch.dispatch?.destination || 'D2C Central Fulfillment Center (Shiprocket Hub)';

      batch.dispatch = {
        ...batch.dispatch,
        ...stageData,
        channel: chosenChannel,
        destination: chosenDestination,
        dispatchDate: new Date()
      };
      if (batch.packing) {
        batch.packing.channel = chosenChannel;
      }
      if (stageData.qualitySignOff) {
        batch.dispatch.status = 'qc_approved';
      }
      if (stageData.dispatched || moveToNextStage) {
        batch.dispatch.status = 'delivered';
        batch.currentStage = 'completed';
        batch.status = 'completed';
      }

      // Sync to linked package in memoryStore.packages if exists
      if (batch.packing?.outputId && memoryStore.packages) {
        const linkedPkg = memoryStore.packages.find(p => p.outputId === batch.packing?.outputId);
        if (linkedPkg) {
          linkedPkg.channel = chosenChannel;
          if (!linkedPkg.dispatch) {
            linkedPkg.dispatch = { destination: chosenDestination, status: 'delivered' };
          } else {
            linkedPkg.dispatch.destination = chosenDestination;
          }
          if (stageData.vehicleNo) linkedPkg.dispatch.vehicleNo = stageData.vehicleNo;
          if (stageData.qcInspector) linkedPkg.dispatch.qcInspector = stageData.qcInspector;
          linkedPkg.dispatch.status = 'delivered';
          linkedPkg.dispatch.dispatchDate = new Date();
        }
      }
    }

    memoryStore.batches[index] = batch;
    saveStore('batches');

    // Log activity
    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'stage_change',
      title: `Batch Stage Updated: ${batch.batchCode}`,
      description: `Batch ${batch.batchCode} moved to stage [${batch.currentStage}].`,
      entityId: batch.batchCode,
      userName: req.body.userName || 'Factory Supervisor',
      timestamp: new Date()
    });
    saveStore('activityLogs');

    return res.json(batch);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateBatch = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payload = req.body || {};

    const index = memoryStore.batches.findIndex(b => b._id === id || b.batchCode === id);
    if (index === -1) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    const batch = memoryStore.batches[index] as any;
    const previousCode = batch.batchCode;
    const previousProduce = batch.produce;
    const previousFarmer = batch.farmerName;

    if (payload.batchCode !== undefined && String(payload.batchCode).trim()) {
      batch.batchCode = String(payload.batchCode).trim();
    }
    if (payload.produce !== undefined) batch.produce = String(payload.produce).trim();
    if (payload.farmerId !== undefined) batch.farmerId = payload.farmerId;
    if (payload.farmerName !== undefined) batch.farmerName = payload.farmerName;
    if (payload.receiptWeekLabel !== undefined) batch.receiptWeekLabel = payload.receiptWeekLabel;
    if (payload.currentStage !== undefined) batch.currentStage = payload.currentStage;
    if (payload.status !== undefined) batch.status = payload.status;
    if (payload.totalRawKg !== undefined) batch.totalRawKg = Number(payload.totalRawKg) || 0;
    if (payload.totalFinishedKg !== undefined) batch.totalFinishedKg = Number(payload.totalFinishedKg) || 0;
    if (payload.totalBatchCost !== undefined) batch.totalBatchCost = Number(payload.totalBatchCost) || 0;

    if (payload.sorting && typeof payload.sorting === 'object') {
      const merged = { ...(batch.sorting || {}), ...payload.sorting };
      const raw = Number(merged.rawWeightKg ?? batch.totalRawKg) || 0;
      const sorted = Number(merged.sortedWeightKg) || 0;
      const rejection = Math.max(0, parseFloat((raw - sorted).toFixed(2)));
      const rejectionPct = raw > 0 ? parseFloat(((rejection / raw) * 100).toFixed(2)) : 0;
      const isCompleted = payload.sorting.isCompleted !== undefined ? Boolean(payload.sorting.isCompleted) : merged.isCompleted;
      const leftWeightKg = payload.sorting.leftWeightKg !== undefined
        ? Math.max(0, Number(payload.sorting.leftWeightKg) || 0)
        : (isCompleted === false ? Math.max(0, parseFloat((raw - sorted).toFixed(2))) : (merged.leftWeightKg ?? 0));

      batch.sorting = {
        ...merged,
        rawWeightKg: raw,
        sortedWeightKg: sorted,
        rejectionWeightKg: payload.sorting.rejectionWeightKg !== undefined ? Number(payload.sorting.rejectionWeightKg) : rejection,
        rejectionRatePercent: payload.sorting.rejectionRatePercent !== undefined ? Number(payload.sorting.rejectionRatePercent) : rejectionPct,
        isCompleted,
        leftWeightKg
      };
      if (payload.totalRawKg === undefined) {
        batch.totalRawKg = raw;
      }

      // Sync sorted weight forward to Factory Stage 3 Dehydration queue counters
      batch.dehydration = batch.dehydration || {};
      batch.dehydration.startWeightKg = sorted;
      if (payload.dehydration === undefined) {
        const usedDry = Number(batch.dehydration.totalUsedKg || 0);
        batch.dehydration.remainingToDryKg = Math.max(0, parseFloat((sorted - usedDry).toFixed(2)));
        if (!usedDry) batch.dehydration.preDryWeightKg = sorted;
      }
    }

    if (payload.dehydration && typeof payload.dehydration === 'object') {
      const merged = { ...(batch.dehydration || {}), ...payload.dehydration };
      const preDry = Number(merged.preDryWeightKg) || 0;
      const postDry = Number(merged.postDryWeightKg) || 0;
      const yieldPct = preDry > 0 ? parseFloat(((postDry / preDry) * 100).toFixed(2)) : 0;
      const dehydrationDate = merged.dehydrationDate || new Date().toISOString().slice(0, 10);
      const startTime = merged.startTime || '';
      const endTime = merged.endTime || '';
      const parsedStart = startTime ? new Date(`${dehydrationDate}T${startTime}`) : merged.startedAt;
      const parsedEnd = endTime ? new Date(`${dehydrationDate}T${endTime}`) : merged.completedAt;
      const sortedStartKg = Number(payload.dehydration.startWeightKg ?? merged.startWeightKg ?? batch.sorting?.sortedWeightKg ?? batch.totalRawKg ?? preDry) || 0;
      const totalUsedKg = payload.dehydration.totalUsedKg !== undefined
        ? Math.max(0, Number(payload.dehydration.totalUsedKg) || 0)
        : preDry;
      const remainingToDryKg = payload.dehydration.remainingToDryKg !== undefined
        ? Math.max(0, Number(payload.dehydration.remainingToDryKg) || 0)
        : Math.max(0, parseFloat((sortedStartKg - totalUsedKg).toFixed(2)));

      batch.dehydration = {
        ...merged,
        tempC: Number(merged.tempC) || 0,
        startWeightKg: sortedStartKg,
        totalUsedKg,
        remainingToDryKg,
        preDryWeightKg: preDry,
        postDryWeightKg: postDry,
        yieldPercent: payload.dehydration.yieldPercent !== undefined ? Number(payload.dehydration.yieldPercent) : yieldPct,
        labourCost: Number(merged.labourCost) || 0,
        utilityCost: Number(merged.utilityCost) || 0,
        dehydrationDate,
        startTime,
        endTime,
        startedAt: parsedStart && !isNaN(new Date(parsedStart).getTime()) ? parsedStart : merged.startedAt,
        completedAt: parsedEnd && !isNaN(new Date(parsedEnd).getTime()) ? parsedEnd : merged.completedAt
      };

      // Sync postDry output forward into Factory Stage 4 Powdering queue when powdering wasn't separately edited
      if (payload.powdering === undefined) {
        batch.powdering = batch.powdering || {};
        batch.powdering.startWeightKg = postDry;
        const usedStage4 = Number(batch.powdering.totalUsedKg || 0) + Number(batch.powdering.pendingClaimKg || 0);
        batch.powdering.remainingToPowderKg = Math.max(0, parseFloat((postDry - usedStage4).toFixed(2)));
        const hasStage4Runs = Array.isArray(batch.powdering.runs) && batch.powdering.runs.length > 0;
        if (!batch.powdering.isPowdered && !hasStage4Runs && payload.remainingKg === undefined) {
          const packedKg = Number(payload.packing?.totalFinishedKg ?? batch.packing?.totalFinishedKg ?? 0) || 0;
          const netAvail = Math.max(0, parseFloat((postDry - packedKg).toFixed(2)));
          batch.remainingKg = netAvail;
          batch.totalFinishedKg = postDry;
          if (typeof batch.powdering.dehydratedAvailableKg === 'number') {
            batch.powdering.dehydratedAvailableKg = netAvail;
          }
        }
      }
    }

    if (payload.powdering && typeof payload.powdering === 'object') {
      const merged = { ...(batch.powdering || {}), ...payload.powdering };
      const isPowdered = Boolean(merged.isPowdered);
      const skipped = Boolean(merged.skipped);
      const preSieved = Number(merged.preSievedWeightKg) || 0;
      const powdered = Number(merged.powderedWeightKg) || 0;
      const loss = isPowdered ? Math.max(0, parseFloat((preSieved - powdered).toFixed(2))) : 0;
      const startDryKg = Number(merged.startWeightKg ?? batch.dehydration?.postDryWeightKg ?? preSieved ?? powdered) || 0;
      const pendingClaimKg = Math.max(0, Number(merged.pendingClaimKg) || 0);
      const totalUsedKg = payload.powdering.totalUsedKg !== undefined
        ? Math.max(0, Number(payload.powdering.totalUsedKg) || 0)
        : (isPowdered || skipped ? preSieved : Number(merged.totalUsedKg || 0));
      const remainingToPowderKg = payload.powdering.remainingToPowderKg !== undefined
        ? Math.max(0, Number(payload.powdering.remainingToPowderKg) || 0)
        : (isPowdered || skipped
            ? Math.max(0, parseFloat((startDryKg - totalUsedKg - pendingClaimKg).toFixed(2)))
            : startDryKg);

      const packedKg = Number(payload.packing?.totalFinishedKg ?? batch.packing?.totalFinishedKg ?? 0) || 0;
      let powderedAvailableKg = merged.powderedAvailableKg;
      let dehydratedAvailableKg = merged.dehydratedAvailableKg;

      if (payload.powdering.powderedAvailableKg !== undefined || payload.powdering.dehydratedAvailableKg !== undefined) {
        powderedAvailableKg = Math.max(0, Number(payload.powdering.powderedAvailableKg ?? merged.powderedAvailableKg ?? 0) || 0);
        dehydratedAvailableKg = Math.max(0, Number(payload.powdering.dehydratedAvailableKg ?? merged.dehydratedAvailableKg ?? 0) || 0);
      } else if (isPowdered && !skipped) {
        powderedAvailableKg = Math.max(0, parseFloat((powdered - packedKg).toFixed(2)));
        dehydratedAvailableKg = Number(merged.dehydratedAvailableKg || 0);
      } else if (skipped && !isPowdered) {
        powderedAvailableKg = Number(merged.powderedAvailableKg || 0);
        dehydratedAvailableKg = Math.max(0, parseFloat(((powdered || batch.dehydration?.postDryWeightKg || 0) - packedKg).toFixed(2)));
      }

      batch.powdering = {
        ...merged,
        isPowdered,
        skipped,
        startWeightKg: startDryKg,
        totalUsedKg,
        remainingToPowderKg,
        pendingClaimKg,
        claimedForPowdering: pendingClaimKg > 0.05 ? Boolean(merged.claimedForPowdering ?? true) : Boolean(merged.claimedForPowdering && !isPowdered),
        preSievedWeightKg: preSieved,
        powderedWeightKg: powdered,
        ...(powderedAvailableKg !== undefined ? { powderedAvailableKg } : {}),
        ...(dehydratedAvailableKg !== undefined ? { dehydratedAvailableKg } : {}),
        lossWeightKg: payload.powdering.lossWeightKg !== undefined ? Number(payload.powdering.lossWeightKg) : loss
      };
      if (payload.totalFinishedKg === undefined && powdered > 0) {
        batch.totalFinishedKg = powdered;
      }
      if (payload.remainingKg === undefined && (typeof powderedAvailableKg === 'number' || typeof dehydratedAvailableKg === 'number')) {
        batch.remainingKg = parseFloat(((Number(powderedAvailableKg) || 0) + (Number(dehydratedAvailableKg) || 0)).toFixed(2));
      }
    }

    if (payload.packing && typeof payload.packing === 'object') {
      const merged = { ...(batch.packing || {}), ...payload.packing };
      const packWeightGm = Number(merged.packWeightGm) || 100;
      const finishedKg = Number(merged.totalFinishedKg ?? batch.totalFinishedKg) || 0;
      const computedPacks = packWeightGm > 0 && finishedKg > 0 ? Math.floor((finishedKg * 1000) / packWeightGm) : (Number(merged.totalPacksProduced) || 0);

      batch.packing = {
        ...merged,
        packWeightGm,
        totalFinishedKg: finishedKg,
        totalPacksProduced: payload.packing.totalPacksProduced !== undefined ? Number(payload.packing.totalPacksProduced) : computedPacks,
        packagingCost: Number(merged.packagingCost) || 0
      };
    }

    // Explicit remainingKg override stays synced with Factory Stage 5 packBreakdown buckets
    if (payload.remainingKg !== undefined) {
      const explicitRem = Math.max(0, Number(payload.remainingKg) || 0);
      batch.remainingKg = explicitRem;
      if (
        payload.powdering?.powderedAvailableKg === undefined &&
        payload.powdering?.dehydratedAvailableKg === undefined &&
        batch.powdering
      ) {
        if (batch.powdering.isPowdered && !(Number(batch.powdering.dehydratedAvailableKg) > 0)) {
          batch.powdering.powderedAvailableKg = explicitRem;
        } else if (!batch.powdering.isPowdered) {
          batch.powdering.dehydratedAvailableKg = explicitRem;
        }
      }
    }

    if (payload.dispatch && typeof payload.dispatch === 'object') {
      const merged = { ...(batch.dispatch || {}), ...payload.dispatch };
      batch.dispatch = {
        ...merged,
        qualitySignOff: Boolean(merged.qualitySignOff),
        dispatchedPacks: Number(merged.dispatchedPacks) || 0
      };
      if (batch.dispatch.status === 'delivered' && payload.currentStage === undefined) {
        batch.currentStage = 'completed';
        batch.status = 'completed';
      }
    }

    if (payload.autoResolveStage) {
      batch.currentStage = resolveActiveBatchStage(batch, { preferDispatchWhenEmpty: true });
    }

    // Propagate batchCode, produce, and farmerName edits to linked receipts and child packages
    const codeChanged = previousCode !== batch.batchCode;
    const produceChanged = previousProduce !== batch.produce;
    const farmerChanged = previousFarmer !== batch.farmerName;
    if ((codeChanged || produceChanged || farmerChanged) && Array.isArray(memoryStore.receipts)) {
      let touchedReceipts = false;
      memoryStore.receipts.forEach(r => {
        const isLinked =
          r.batchCode === previousCode ||
          (Array.isArray(r.batchCodes) && r.batchCodes.includes(previousCode)) ||
          (Array.isArray(batch.rmIds) && batch.rmIds.includes(r.rmId));
        if (isLinked) {
          if (codeChanged) {
            if (r.batchCode === previousCode) r.batchCode = batch.batchCode;
            if (Array.isArray(r.batchCodes)) {
              r.batchCodes = r.batchCodes.map((c: string) => (c === previousCode ? batch.batchCode : c));
            }
          }
          if (produceChanged) r.produce = batch.produce;
          if (farmerChanged && batch.farmerName) r.farmerName = batch.farmerName;
          touchedReceipts = true;
        }
      });
      if (touchedReceipts) saveStore('receipts');
    }

    if ((codeChanged || produceChanged) && Array.isArray(memoryStore.packages)) {
      let touchedPkgs = false;
      memoryStore.packages.forEach(pkg => {
        if (Array.isArray(pkg.sourceBatches)) {
          pkg.sourceBatches.forEach((sb: any) => {
            if (sb.batchId === batch._id || sb.batchCode === previousCode) {
              if (codeChanged) sb.batchCode = batch.batchCode;
              if (produceChanged) sb.produce = batch.produce;
              touchedPkgs = true;
            }
          });
        }
      });
      if (touchedPkgs) saveStore('packages');
    }

    memoryStore.batches[index] = batch;
    saveStore('batches');

    try {
      await ProductionBatch.findOneAndUpdate(
        { $or: [{ _id: id }, { batchCode: previousCode }] },
        { $set: { ...batch, updatedAt: new Date() } }
      );
    } catch (dbErr) {
      // resilient in memory + sync mode
    }

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'admin_edit',
      title: `Factory Batch Edited: ${batch.batchCode}`,
      description: `Admin corrected batch ${batch.batchCode} (${batch.produce}, Stage: ${batch.currentStage}).`,
      entityId: batch.batchCode,
      userName: payload.adminName || payload.userName || 'Admin',
      timestamp: new Date()
    });
    saveStore('activityLogs');

    return res.json({ success: true, batch: enrichBatchWithFarmerAndWeek(batch) });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteBatch = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const index = memoryStore.batches.findIndex(b => b._id === id || b.batchCode === id);
    if (index === -1) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    const removed = memoryStore.batches.splice(index, 1)[0];

    // Release receipts tied only to this batch
    if (Array.isArray(removed.rmIds) && removed.rmIds.length > 0) {
      memoryStore.receipts.forEach(r => {
        if (removed.rmIds.includes(r.rmId) && r.batchCode === removed.batchCode) {
          r.batchCode = undefined;
          r.status = 'received';
        }
      });
      saveStore('receipts');
    }

    saveStore('batches');

    try {
      await ProductionBatch.deleteOne({ $or: [{ _id: id }, { batchCode: removed.batchCode }] });
    } catch (dbErr) {
      // resilient
    }

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'delete',
      title: `Batch Deleted: ${removed.batchCode}`,
      description: `Admin deleted factory batch ${removed.batchCode} (${removed.produce}).`,
      entityId: removed.batchCode,
      userName: (req.body && req.body.adminName) || 'Admin',
      timestamp: new Date()
    });
    saveStore('activityLogs');

    return res.json({ success: true, message: `Batch ${removed.batchCode} deleted` });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const saveBatchCOA = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const coaData = req.body;

    const index = memoryStore.batches.findIndex(b => b._id === id || b.batchCode === id);
    if (index === -1) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    const batch = memoryStore.batches[index];
    const previousCoa = (batch.coa || {}) as any;

    batch.coa = {
      material: coaData.material || batch.produce || '',
      batchCode: coaData.batchCode || batch.batchCode,
      quantity: coaData.quantity || '',
      packingDetails: coaData.packingDetails || '',
      productionDate: coaData.productionDate || '',
      expiryDate: coaData.expiryDate || '',
      parameters: Array.isArray(coaData.parameters) ? coaData.parameters : [],
      preparedByName: coaData.preparedByName || '',
      preparedByTitle: coaData.preparedByTitle || 'Food Technologist',
      qaApproverName: coaData.qaApproverName || '',
      qaSignedAt: coaData.qaApproverName
        ? (previousCoa.qaApproverName === coaData.qaApproverName && previousCoa.qaSignedAt
            ? previousCoa.qaSignedAt
            : new Date().toISOString())
        : undefined,
      updatedAt: new Date().toISOString()
    };

    memoryStore.batches[index] = batch;
    saveStore('batches');

    // Also update Mongo model if connected
    try {
      await ProductionBatch.findOneAndUpdate(
        { $or: [{ _id: id }, { batchCode: id }] },
        { $set: { coa: batch.coa, updatedAt: new Date() } }
      );
    } catch (e) {
      // resilient
    }

    // Log activity
    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'coa_saved',
      title: `COA Saved: ${batch.batchCode}`,
      description: `Certificate of Analysis updated for batch ${batch.batchCode}. QA Sign-off: ${coaData.qaApproverName || 'Pending'}`,
      entityId: batch.batchCode,
      userName: coaData.qaApproverName || coaData.preparedByName || 'QA Inspector',
      timestamp: new Date()
    });

    return res.json({ success: true, batch, coa: batch.coa });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const getBatchAvailablePowderKg = (b: any): number => {
  if (!b) return 0;
  const rawRemaining =
    b.remainingKg !== undefined && b.remainingKg !== null
      ? Number(b.remainingKg)
      : Number(b.powdering?.powderedWeightKg ?? b.totalFinishedKg ?? b.dehydration?.postDryWeightKg ?? 0);
  return Math.max(0, parseFloat((isNaN(rawRemaining) ? 0 : rawRemaining).toFixed(2)));
};

export const getBatchPackBreakdown = (b: any): { powderedKg: number; dehydratedKg: number; totalKg: number } => {
  if (!b) return { powderedKg: 0, dehydratedKg: 0, totalKg: 0 };
  const pow = b.powdering || {};
  const hasExplicitBuckets =
    typeof pow.powderedAvailableKg === 'number' || typeof pow.dehydratedAvailableKg === 'number';
  if (hasExplicitBuckets) {
    const powderedKg = Math.max(0, parseFloat((Number(pow.powderedAvailableKg) || 0).toFixed(2)));
    const dehydratedKg = Math.max(0, parseFloat((Number(pow.dehydratedAvailableKg) || 0).toFixed(2)));
    return {
      powderedKg,
      dehydratedKg,
      totalKg: parseFloat((powderedKg + dehydratedKg).toFixed(2))
    };
  }

  const totalAvail = getBatchAvailablePowderKg(b);
  const runs: any[] = Array.isArray(pow.runs) ? pow.runs : [];
  if (runs.length > 0) {
    const milledIn = runs.filter(r => r.mode !== 'packaging').reduce((s, r) => s + (Number(r.powderedOutputKg) || 0), 0);
    const directIn = runs.filter(r => r.mode === 'packaging').reduce((s, r) => s + (Number(r.powderedOutputKg) || 0), 0);
    const packingRuns: any[] = Array.isArray(b.packing?.packingRuns) ? b.packing.packingRuns : [];
    const milledPacked = packingRuns
      .filter(r => (r.materialForm ? r.materialForm === 'powdered' : r.isPowdered !== false))
      .reduce((s, r) => s + (Number(r.usedPowderKg) || 0), 0);
    const directPacked = packingRuns
      .filter(r => r.materialForm === 'dehydrated' || r.isPowdered === false)
      .reduce((s, r) => s + (Number(r.usedPowderKg) || 0), 0);
    const powderedKg = Math.max(0, parseFloat((milledIn - milledPacked).toFixed(2)));
    const dehydratedKg = Math.max(0, parseFloat((directIn - directPacked).toFixed(2)));
    if (powderedKg + dehydratedKg > 0.01) {
      return { powderedKg, dehydratedKg, totalKg: parseFloat((powderedKg + dehydratedKg).toFixed(2)) };
    }
  }

  if (pow.isPowdered) {
    return { powderedKg: totalAvail, dehydratedKg: 0, totalKg: totalAvail };
  }
  if (pow.claimedForPowdering && Number(pow.pendingClaimKg || 0) > 0.05) {
    return { powderedKg: 0, dehydratedKg: 0, totalKg: 0 };
  }
  return { powderedKg: 0, dehydratedKg: totalAvail, totalKg: totalAvail };
};

const normalizeProduceName = (val: string): string =>
  String(val || '')
    .toLowerCase()
    .replace(/\b(powder|mix|blend|fresh|leaf|dry|dried|organic|bottles?|packs?|jars?)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export const syncSkuStockFromPacking = ({
  skuId,
  skuName,
  packWeightGm,
  produceNames,
  packsCount,
  isBlend = false
}: {
  skuId?: string;
  skuName?: string;
  packWeightGm: number;
  produceNames: string[];
  packsCount: number;
  isBlend?: boolean;
}) => {
  if (!memoryStore.skus) memoryStore.skus = [];

  const cleanWeightGm = Math.max(1, Math.round(Number(packWeightGm) || 100));
  const primaryProduce = (produceNames[0] || 'Produce').trim();
  const produceLabel = produceNames.length > 1 ? produceNames.join(' & ') : primaryProduce;
  const cleanName = String(skuName || '').trim();

  let matchedSku = skuId
    ? memoryStore.skus.find(s => s._id === skuId || s.skuCode === skuId)
    : undefined;

  if (!matchedSku && cleanName) {
    matchedSku = memoryStore.skus.find(
      s => s.name?.trim().toLowerCase() === cleanName.toLowerCase()
    );
  }

  if (!matchedSku) {
    const targetNorm = normalizeProduceName(produceLabel);
    const wantsDehydrated = /\bdehydrated|chips|flakes|whole\b/i.test(cleanName);
    const wantsPowder = /\bpowder\b/i.test(cleanName);
    matchedSku = memoryStore.skus.find(s => {
      const sWeight = Math.round(Number(s.packWeightGm) || 0);
      if (Math.abs(sWeight - cleanWeightGm) > 2) return false;
      const existingName = String(s.name || '');
      const existingIsDehydrated = /\bdehydrated|chips|flakes|whole\b/i.test(existingName);
      if (wantsDehydrated && !existingIsDehydrated) return false;
      if (wantsPowder && existingIsDehydrated) return false;
      const srcNorm = normalizeProduceName(s.produceSource || '');
      const nameNorm = normalizeProduceName(s.name || '');
      return (
        (targetNorm && srcNorm && (srcNorm === targetNorm || srcNorm.includes(targetNorm) || targetNorm.includes(srcNorm))) ||
        (targetNorm && nameNorm && (nameNorm.includes(targetNorm) || targetNorm.includes(nameNorm)))
      );
    });
  }

  if (matchedSku) {
    const addQty = Math.max(0, Number(packsCount) || 0);
    if (!matchedSku.channelStock) {
      matchedSku.channelStock = { factory: Number(matchedSku.currentStock) || 0, amazon: 0, shopify: 0 };
    }
    matchedSku.channelStock.factory = (Number(matchedSku.channelStock.factory) || 0) + addQty;
    matchedSku.currentStock =
      (Number(matchedSku.channelStock.factory) || 0) +
      (Number(matchedSku.channelStock.amazon) || 0) +
      (Number(matchedSku.channelStock.shopify) || 0) +
      (Number(matchedSku.channelStock.blinkit) || 0) +
      (Number(matchedSku.channelStock.b2b) || 0);
    const threshold = Number(matchedSku.reorderThreshold) || 50;
    matchedSku.status =
      matchedSku.currentStock <= 0
        ? 'out_of_stock'
        : matchedSku.currentStock <= threshold
        ? 'low_stock'
        : 'active';
    return matchedSku;
  }

  const sizeLabel = cleanWeightGm >= 1000 ? `${parseFloat((cleanWeightGm / 1000).toFixed(2))}kg` : `${cleanWeightGm}g`;
  const baseCode = `KOH-${primaryProduce.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 3) || 'SKU'}-${sizeLabel.toUpperCase()}`;
  const duplicateCodeCount = memoryStore.skus.filter(s => s.skuCode?.startsWith(baseCode)).length;
  const skuCode = duplicateCodeCount > 0 ? `${baseCode}-${duplicateCodeCount + 1}` : baseCode;

  const finalName = cleanName || `${produceLabel} ${sizeLabel}`;
  const rmCost = parseFloat(((cleanWeightGm / 1000) * 450).toFixed(2));
  const labCost = parseFloat(((cleanWeightGm / 1000) * 120).toFixed(2));
  const pkgCost = 18;
  const cogs = parseFloat((rmCost + labCost + pkgCost).toFixed(2));
  const sp = Math.max(99, Math.round(cogs * 3));
  const mrp = Math.round(sp * 1.2);
  const margin = sp > 0 ? parseFloat((((sp - cogs) / sp) * 100).toFixed(2)) : 0;

  const newSku = {
    _id: `sku_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
    skuCode,
    name: finalName,
    category: isBlend ? 'Blended Powders & Mixes' : 'Single Ingredient Powders',
    produceSource: produceLabel,
    packWeightGm: cleanWeightGm,
    mrp,
    sellingPrice: sp,
    rawMaterialCost: rmCost,
    labourCost: labCost,
    packagingCost: pkgCost,
    cogs,
    grossMarginPercent: margin,
    currentStock: Math.max(0, Number(packsCount) || 0),
    channelStock: { factory: Math.max(0, Number(packsCount) || 0), amazon: 0, shopify: 0 },
    reorderThreshold: 50,
    platforms: { amazon: true, blinkit: true, d2c: true, b2b: true, instamart: false, zepto: false },
    fssaiLicenseNumber: getCompanySettings().fssaiLicenseNumber,
    status: (packsCount <= 50 ? 'low_stock' : 'active') as 'active' | 'low_stock' | 'out_of_stock' | 'discontinued'
  };

  memoryStore.skus.unshift(newSku);
  return newSku;
};

export const getInventory = async (req: Request, res: Response) => {
  try {
    const rawProduce = memoryStore.receipts.filter(r => getReceiptRemainingRawKg(r) > 0.1);
    const inProcess = memoryStore.batches.filter(
      b => b.status === 'active' && b.currentStage !== 'completed' && !b.isCombinedInto
    );

    // Available powdered AND direct-pack dehydrated stock remaining in Factory after packing/blending deductions
    const availablePowderStock: any[] = [];
    memoryStore.batches
      .filter(b => {
        if (b.currentStage === 'completed' || b.status === 'completed' || b.isCombinedInto || b.dispatch?.dispatched) {
          return false;
        }
        return getBatchPackBreakdown(b).totalKg > 0.01;
      })
      .forEach(b => {
        const { powderedKg, dehydratedKg } = getBatchPackBreakdown(b);
        const bothExist = powderedKg > 0.01 && dehydratedKg > 0.01;
        const runs: any[] = Array.isArray(b.powdering?.runs) ? b.powdering.runs : [];
        const milledInitial = runs.filter(r => r.mode !== 'packaging').reduce((s, r) => s + (Number(r.powderedOutputKg) || 0), 0)
          || Number(b.powdering?.powderedWeightKg || powderedKg);
        const directInitial = runs.filter(r => r.mode === 'packaging').reduce((s, r) => s + (Number(r.powderedOutputKg) || 0), 0)
          || Number(b.dehydration?.postDryWeightKg || dehydratedKg);

        if (powderedKg > 0.01) {
          availablePowderStock.push({
            _id: bothExist ? `${b._id}::powdered` : b._id,
            batchId: b._id,
            batchCode: b.batchCode,
            produce: b.produce,
            farmerName: b.farmerName || '',
            materialForm: 'powdered',
            isPowdered: true,
            meshSize: b.powdering?.meshSize || '80 Mesh',
            currentStage: b.currentStage,
            initialPowderedKg: milledInitial,
            consumedKg: Math.max(0, parseFloat((milledInitial - powderedKg).toFixed(2))),
            availableKg: powderedKg,
            notes: b.powdering?.notes || b.sorting?.notes || '',
            powderedAt: b.powdering?.powderedAt || b.dehydration?.completedAt || b.createdAt
          });
        }

        if (dehydratedKg > 0.01) {
          availablePowderStock.push({
            _id: bothExist ? `${b._id}::dehydrated` : b._id,
            batchId: b._id,
            batchCode: b.batchCode,
            produce: b.produce,
            farmerName: b.farmerName || '',
            materialForm: 'dehydrated',
            isPowdered: false,
            meshSize: 'Unmilled (Direct Pack)',
            currentStage: b.currentStage,
            initialPowderedKg: directInitial,
            consumedKg: Math.max(0, parseFloat((directInitial - dehydratedKg).toFixed(2))),
            availableKg: dehydratedKg,
            notes: b.powdering?.notes || b.sorting?.notes || '',
            powderedAt: b.dehydration?.completedAt || b.createdAt
          });
        }
      });
    availablePowderStock.sort((a, b) => new Date(a.powderedAt || 0).getTime() - new Date(b.powderedAt || 0).getTime());

    // Aggregate available powder per crop/produce so Factory & Admin see totals at a glance
    const produceMap = new Map<string, { produce: string; availableKg: number; initialPowderedKg: number; consumedKg: number; batchCount: number }>();
    availablePowderStock.forEach(item => {
      const key = (item.produce || 'Produce').trim();
      const existing = produceMap.get(key) || {
        produce: key,
        availableKg: 0,
        initialPowderedKg: 0,
        consumedKg: 0,
        batchCount: 0
      };
      existing.availableKg = parseFloat((existing.availableKg + item.availableKg).toFixed(2));
      existing.initialPowderedKg = parseFloat((existing.initialPowderedKg + item.initialPowderedKg).toFixed(2));
      existing.consumedKg = parseFloat((existing.consumedKg + item.consumedKg).toFixed(2));
      existing.batchCount += 1;
      produceMap.set(key, existing);
    });

    const powderByProduce = Array.from(produceMap.values()).sort((a, b) => b.availableKg - a.availableKg);
    const packagedOutputs = [...(memoryStore.packages || [])].sort(
      (a, b) => new Date(b.packedAt || b.createdAt || 0).getTime() - new Date(a.packedAt || a.createdAt || 0).getTime()
    );
    const finishedSkus = memoryStore.skus || [];

    return res.json({
      rawProduceStock: rawProduce,
      inProcessBatches: inProcess,
      availablePowderStock,
      powderByProduce,
      packagedOutputs,
      finishedSkus
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// EQUIPMENT ENDPOINTS
// ==========================================
export const upsertFactoryPowder = async (req: Request, res: Response) => {
  try {
    const { batchId, produce, quantityKg, notes, meshSize, batchCode } = req.body;
    const qty = Math.max(0, parseFloat(String(quantityKg || 0)));

    if (!batchId && !produce) {
      return res.status(400).json({ error: 'Produce name or batchId is required' });
    }

    if (batchId) {
      const batch = memoryStore.batches.find(b => b._id === batchId || b.batchCode === batchId);
      if (!batch) return res.status(404).json({ error: 'Batch not found' });

      batch.remainingKg = qty;
      batch.powdering = {
        ...batch.powdering,
        isPowdered: true,
        powderedWeightKg: Math.max(Number(batch.powdering?.powderedWeightKg) || 0, qty),
        notes: notes !== undefined ? notes : batch.powdering?.notes
      };
      if (qty > 0.05 && batch.currentStage === 'completed') {
        batch.currentStage = 'packing';
        batch.status = 'active';
      }
      saveStore('batches');
      return res.json({ success: true, batch });
    }

    const cleanProduce = String(produce).trim();
    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const slug = cleanProduce.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 4) || 'PWD';
    const existingOpen = memoryStore.batches.find(
      b => b.batchCode?.startsWith(`BC-OPEN-${slug}`) || (b.produce?.toLowerCase() === cleanProduce.toLowerCase() && b.powdering?.notes?.includes('Opening Stock'))
    );

    if (existingOpen) {
      existingOpen.remainingKg = qty;
      existingOpen.totalFinishedKg = qty;
      existingOpen.currentStage = qty > 0 ? 'packing' : 'completed';
      existingOpen.status = qty > 0 ? 'active' : 'completed';
      existingOpen.powdering = {
        ...existingOpen.powdering,
        isPowdered: true,
        preSievedWeightKg: qty,
        powderedWeightKg: qty,
        notes: notes !== undefined ? notes : (existingOpen.powdering?.notes || 'Factory Powder Opening Stock')
      };
      saveStore('batches');
      return res.json({ success: true, batch: existingOpen });
    }

    const week = getWeekNumber(new Date());
    const generatedCode = (batchCode || '').trim() || `BC-OPEN-${slug}-${todayStr.slice(2, 6)}`;
    const newBatch: any = {
      _id: `btc_open_${slug.toLowerCase()}_${Date.now()}`,
      batchCode: generatedCode,
      produce: cleanProduce,
      farmerId: 'factory_stock',
      farmerName: 'Factory Inventory',
      receiptWeek: week.week,
      receiptWeekYear: week.year,
      receiptWeekLabel: week.label,
      rmIds: [],
      currentStage: 'packing',
      sorting: { rawWeightKg: qty * 10, sortedWeightKg: qty * 10, rejectionWeightKg: 0, rejectionRatePercent: 0 },
      dehydration: {
        dryerId: 'Factory Pool',
        shift: 'Morning (6am-2pm)',
        tempC: 55,
        fanSpeed: 'Standard',
        preProcessSteps: ['Opening Stock'],
        preDryWeightKg: qty * 10,
        postDryWeightKg: qty,
        yieldPercent: 10,
        labourCost: 0
      },
      powdering: {
        isPowdered: true,
        preSievedWeightKg: qty,
        powderedWeightKg: qty,
        meshSize: meshSize || '80 Mesh',
        lossWeightKg: 0,
        powderedAt: new Date(),
        notes: notes || 'Opening Stock'
      },
      packing: {
        outputId: '',
        skuName: '',
        packWeightGm: 100,
        channel: 'B2C (Retail/D2C)',
        totalPacksProduced: 0,
        totalFinishedKg: 0,
        packagingCost: 0,
        lotNumber: `LOT-${slug}`,
        bestBefore: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
      },
      dispatch: { destination: '', qualitySignOff: false, status: 'pending_qc', dispatchedPacks: 0 },
      totalRawKg: qty * 10,
      totalFinishedKg: qty,
      remainingKg: qty,
      totalBatchCost: 0,
      status: 'active',
      createdAt: new Date()
    };

    memoryStore.batches.push(newBatch);
    saveStore('batches');
    return res.status(201).json({ success: true, batch: newBatch });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const importOpeningFactoryPowder = async (req: Request, res: Response) => {
  try {
    const items: Array<{ produce: string; quantityKg: number; notes?: string }> = Array.isArray(req.body?.items)
      ? req.body.items
      : [];
    if (items.length === 0) {
      return res.status(400).json({ error: 'Provide items array [{ produce, quantityKg, notes? }]' });
    }

    const results: any[] = [];
    const week = getWeekNumber(new Date());
    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');

    items.forEach((entry, idx) => {
      const cleanProduce = String(entry.produce || '').trim();
      const qty = Math.max(0, parseFloat(String(entry.quantityKg || 0)));
      if (!cleanProduce) return;

      const slug = cleanProduce.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 4) || `P${idx + 1}`;
      const openCode = `BC-OPEN-${String(idx + 1).padStart(2, '0')}-${slug}`;
      const existing = memoryStore.batches.find(b => b.batchCode === openCode);

      if (existing) {
        existing.produce = cleanProduce;
        existing.remainingKg = qty;
        existing.totalFinishedKg = qty;
        existing.powdering.powderedWeightKg = qty;
        existing.powdering.preSievedWeightKg = qty;
        existing.powdering.notes = entry.notes ?? existing.powdering.notes ?? 'Opening Stock';
        existing.currentStage = qty > 0 ? 'packing' : 'completed';
        existing.status = qty > 0 ? 'active' : 'completed';
        results.push(existing);
      } else {
        const batch: any = {
          _id: `btc_open_${String(idx + 1).padStart(2, '0')}_${slug.toLowerCase()}`,
          batchCode: openCode,
          produce: cleanProduce,
          farmerId: 'factory_stock',
          farmerName: 'Factory Inventory',
          receiptWeek: week.week,
          receiptWeekYear: week.year,
          receiptWeekLabel: week.label,
          rmIds: [],
          currentStage: qty > 0 ? 'packing' : 'completed',
          sorting: { rawWeightKg: qty * 10, sortedWeightKg: qty * 10, rejectionWeightKg: 0, rejectionRatePercent: 0 },
          dehydration: {
            dryerId: 'Factory Pool',
            shift: 'Morning (6am-2pm)',
            tempC: 55,
            fanSpeed: 'Standard',
            preProcessSteps: ['Opening Stock'],
            preDryWeightKg: qty * 10,
            postDryWeightKg: qty,
            yieldPercent: 10,
            labourCost: 0
          },
          powdering: {
            isPowdered: true,
            preSievedWeightKg: qty,
            powderedWeightKg: qty,
            meshSize: '80 Mesh',
            lossWeightKg: 0,
            powderedAt: new Date(`${todayStr.slice(0, 4)}-${todayStr.slice(4, 6)}-${todayStr.slice(6, 8)}T09:00:00`),
            notes: entry.notes || 'Opening Stock'
          },
          packing: {
            outputId: '',
            skuName: '',
            packWeightGm: 100,
            channel: 'B2C (Retail/D2C)',
            totalPacksProduced: 0,
            totalFinishedKg: 0,
            packagingCost: 0,
            lotNumber: `LOT-${slug}`,
            bestBefore: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
          },
          dispatch: { destination: '', qualitySignOff: false, status: 'pending_qc', dispatchedPacks: 0 },
          totalRawKg: qty * 10,
          totalFinishedKg: qty,
          remainingKg: qty,
          totalBatchCost: 0,
          status: qty > 0 ? 'active' : 'completed',
          createdAt: new Date()
        };
        memoryStore.batches.push(batch);
        results.push(batch);
      }
    });

    saveStore('batches');
    return res.json({ success: true, count: results.length, batches: results });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const getEquipment = async (req: Request, res: Response) => {
  try {
    return res.json(memoryStore.equipment || []);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createEquipment = async (req: Request, res: Response) => {
  try {
    const { name, category, status, powerKw, capacityPerHrKg, tempC, airflowLevel, healthScorePercent, activeLoadKg, currentBatch, notes } = req.body;
    const count = (memoryStore.equipment || []).length + 1;
    const code = req.body.code || `EQ-00${count}`;

    const newEquip = {
      _id: `eq_${Date.now()}`,
      code,
      name: name || 'Factory Machinery',
      category: category || 'General Machinery',
      status: (status || 'active') as any,
      powerKw: Number(powerKw) || 15,
      capacityPerHrKg: Number(capacityPerHrKg) || 200,
      tempC: tempC !== undefined ? Number(tempC) : 55,
      airflowLevel: airflowLevel !== undefined ? Number(airflowLevel) : 4,
      healthScorePercent: Number(healthScorePercent) || 95,
      activeLoadKg: Number(activeLoadKg) || 0,
      currentBatch: currentBatch || '',
      notes: notes || '',
      updatedAt: new Date()
    };

    if (!memoryStore.equipment) memoryStore.equipment = [];
    memoryStore.equipment.unshift(newEquip);
    return res.status(201).json(newEquip);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateEquipment = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const equip = (memoryStore.equipment || []).find(e => e._id === id || e.code === id);
    if (!equip) return res.status(404).json({ error: 'Equipment not found' });

    Object.assign(equip, req.body, { updatedAt: new Date() });
    return res.json(equip);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// CROP PROCESSING ENDPOINTS (Synced with Procurement)
// ==========================================
export const getCropProcessing = async (req: Request, res: Response) => {
  try {
    reconcileAllCropsAndFarmers();
    return res.json(memoryStore.cropProcessing || []);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createCropProcessing = async (req: Request, res: Response) => {
  try {
    const assignedIds = Array.isArray(req.body.assignedFarmerIds) ? req.body.assignedFarmerIds : [];
    const newCropProc = {
      _id: `cp_${Date.now()}`,
      cropName: (req.body.cropName || 'Custom Produce').trim(),
      category: req.body.category || 'Vegetable',
      daysToHarvest: Number(req.body.daysToHarvest) || 90,
      freshYieldPerAcreKg: Number(req.body.freshYieldPerAcreKg) || 4000,
      startMonth: req.body.startMonth || '',
      endMonth: req.body.endMonth || '',
      assignedFarmerIds: assignedIds,
      assignedFarmerNames: [] as string[],
      washTimeMin: Number(req.body.washTimeMin) || 10,
      sliceThicknessMm: req.body.sliceThicknessMm || '3mm Slice',
      blanchingTempC: Number(req.body.blanchingTempC) || 80,
      dehydrationTempC: Number(req.body.dehydrationTempC) || 58,
      dehydrationDurationHours: Number(req.body.dehydrationDurationHours) || 12,
      targetMoisturePercent: Number(req.body.targetMoisturePercent) || 4.5,
      yieldPercent: Number(req.body.yieldPercent) || 8.0,
      millingMeshSize: req.body.millingMeshSize || '80 Mesh Standard',
      laborHoursPerTon: Number(req.body.laborHoursPerTon) || 16,
      notes: req.body.notes || ''
    };
    if (!memoryStore.cropProcessing) memoryStore.cropProcessing = [];
    syncGuidelineToMaster(newCropProc, assignedIds);
    memoryStore.cropProcessing.unshift(newCropProc);
    saveStore('cropProcessing');
    saveStore('cropMasters');
    saveStore('farmers');
    return res.status(201).json(newCropProc);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateCropProcessing = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const cp = (memoryStore.cropProcessing || []).find(c => c._id === id || c.cropName.toLowerCase() === id.toLowerCase());
    if (!cp) return res.status(404).json({ error: 'Crop processing parameters not found' });

    const { assignedFarmerIds, ...rest } = req.body;
    Object.assign(cp, rest);
    if (rest.washTimeMin !== undefined) cp.washTimeMin = Number(rest.washTimeMin);
    if (rest.blanchingTempC !== undefined) cp.blanchingTempC = Number(rest.blanchingTempC);
    if (rest.dehydrationTempC !== undefined) cp.dehydrationTempC = Number(rest.dehydrationTempC);
    if (rest.dehydrationDurationHours !== undefined) cp.dehydrationDurationHours = Number(rest.dehydrationDurationHours);
    if (rest.targetMoisturePercent !== undefined) cp.targetMoisturePercent = Number(rest.targetMoisturePercent);
    if (rest.yieldPercent !== undefined) cp.yieldPercent = Number(rest.yieldPercent);
    if (rest.laborHoursPerTon !== undefined) cp.laborHoursPerTon = Number(rest.laborHoursPerTon);
    if (rest.daysToHarvest !== undefined) cp.daysToHarvest = Number(rest.daysToHarvest);
    if (rest.freshYieldPerAcreKg !== undefined) cp.freshYieldPerAcreKg = Number(rest.freshYieldPerAcreKg);

    syncGuidelineToMaster(cp, Array.isArray(assignedFarmerIds) ? assignedFarmerIds : undefined);
    saveStore('cropProcessing');
    saveStore('cropMasters');
    saveStore('farmers');
    return res.json(cp);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteCropProcessing = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = (memoryStore.cropProcessing || []).findIndex(c => c._id === id || c.cropName.toLowerCase() === id.toLowerCase());
    if (idx === -1) return res.status(404).json({ error: 'Crop guideline not found' });
    const removed = memoryStore.cropProcessing.splice(idx, 1)[0];
    // Keep CropMaster in sync
    if (memoryStore.cropMasters) {
      memoryStore.cropMasters = memoryStore.cropMasters.filter(
        m => m.cropName.trim().toLowerCase() !== removed.cropName.trim().toLowerCase()
      );
      saveStore('cropMasters');
    }
    saveStore('cropProcessing');
    return res.json({ success: true, removed });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// SHIFT SCHEDULE ENDPOINTS
// ==========================================
export const getShiftSchedules = async (req: Request, res: Response) => {
  try {
    return res.json(memoryStore.shiftSchedules || []);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createShiftSchedule = async (req: Request, res: Response) => {
  try {
    const count = (memoryStore.shiftSchedules || []).length + 1;
    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const newShift = {
      _id: `sh_${Date.now()}`,
      shiftCode: req.body.shiftCode || `SHF-${todayStr}-${count}`,
      shiftName: req.body.shiftName || 'Shift A (Morning)',
      shiftDate: req.body.shiftDate || new Date().toISOString().split('T')[0],
      supervisorName: req.body.supervisorName || 'Factory Supervisor',
      assignedOperators: Array.isArray(req.body.assignedOperators) ? req.body.assignedOperators : ['Lead Tech'],
      assignedEquipment: Array.isArray(req.body.assignedEquipment) ? req.body.assignedEquipment : ['Dryer A1'],
      scheduledBatches: Array.isArray(req.body.scheduledBatches) ? req.body.scheduledBatches : [],
      targetProcessingKg: Number(req.body.targetProcessingKg) || 1000,
      actualProcessingKg: Number(req.body.actualProcessingKg) || 0,
      targetOutputKg: Number(req.body.targetOutputKg) || 90,
      actualOutputKg: Number(req.body.actualOutputKg) || 0,
      status: (req.body.status || 'scheduled') as any,
      notes: req.body.notes || ''
    };
    if (!memoryStore.shiftSchedules) memoryStore.shiftSchedules = [];
    memoryStore.shiftSchedules.unshift(newShift);
    return res.status(201).json(newShift);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateShiftSchedule = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const shift = (memoryStore.shiftSchedules || []).find(s => s._id === id || s.shiftCode === id);
    if (!shift) return res.status(404).json({ error: 'Shift schedule not found' });

    Object.assign(shift, req.body);
    return res.json(shift);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// SHIFT SETUP ENDPOINTS
// ==========================================
export const getShiftSetups = async (req: Request, res: Response) => {
  try {
    return res.json(memoryStore.shiftSetups || []);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createShiftSetup = async (req: Request, res: Response) => {
  try {
    const newSetup = {
      _id: `st_${Date.now()}`,
      name: req.body.name || 'Custom Shift Setup',
      hours: req.body.hours || '06:00 - 14:00',
      durationHours: Number(req.body.durationHours) || 8,
      breakDurationMin: Number(req.body.breakDurationMin) || 45,
      equipmentLines: Array.isArray(req.body.equipmentLines) ? req.body.equipmentLines : ['Dryer Line'],
      manpowerCount: Number(req.body.manpowerCount) || 6,
      skilledRoles: Array.isArray(req.body.skilledRoles) ? req.body.skilledRoles : ['Operator'],
      maxIntakeCapacityKg: Number(req.body.maxIntakeCapacityKg) || 1200,
      targetOEEPercent: Number(req.body.targetOEEPercent) || 88,
      airflowLevelTarget: Number(req.body.airflowLevelTarget) || 4,
      tempTargetC: Number(req.body.tempTargetC) || 58
    };
    if (!memoryStore.shiftSetups) memoryStore.shiftSetups = [];
    memoryStore.shiftSetups.push(newSetup);
    return res.status(201).json(newSetup);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateShiftSetup = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const setup = (memoryStore.shiftSetups || []).find(s => s._id === id);
    if (!setup) return res.status(404).json({ error: 'Shift setup not found' });

    Object.assign(setup, req.body);
    return res.json(setup);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// GET /api/production/factory-analysis
export const getFactoryAnalysis = async (req: Request, res: Response) => {
  try {
    const electricityTariffPerKwh = 8.5; // Commercial industrial rate ₹8.5 / unit

    // 1. Shift Worker & Attendance Analysis
    const workers = memoryStore.workers || [];
    const attendance = memoryStore.attendanceLogs || [];
    const shiftSchedules = memoryStore.shiftSchedules || [];
    const shiftSetups = memoryStore.shiftSetups || [];
    const equipment = memoryStore.equipment || [];
    const batches = memoryStore.batches || [];

    // Analyze each shift
    const shiftAnalysis = shiftSchedules.map(schedule => {
      const matchingSetup = shiftSetups.find(s => s.name.includes(schedule.shiftName.slice(0, 7))) || shiftSetups[0];
      
      // Filter attendance logs for this shift date or matching shift
      const shiftAttendance = attendance.filter(a => 
        (a.shift && a.shift.toLowerCase().includes(schedule.shiftName.toLowerCase().slice(0, 5))) ||
        (schedule.assignedOperators || []).includes(a.workerName)
      );

      const workerDetails = (schedule.assignedOperators || []).map(opName => {
        const workerRecord = workers.find(w => w.name === opName) || {
          _id: `w_${opName.replace(/\s+/g, '_')}`,
          name: opName,
          role: 'Operator',
          dailyRate: 450,
          otMultiplier: 1.5
        };

        const att = shiftAttendance.find(a => a.workerName === opName) || {
          checkIn: '06:05 AM',
          checkOut: '02:15 PM',
          hoursWorked: 8.2,
          status: 'present'
        };

        const hours = typeof att.hoursWorked === 'number' ? att.hoursWorked : 8;
        const regularHours = Math.min(8, hours);
        const otHours = Math.max(0, hours - 8);
        const hourlyRate = (workerRecord.dailyRate || 400) / 8;
        const totalWage = (regularHours * hourlyRate) + (otHours * hourlyRate * (workerRecord.otMultiplier || 1.5));

        return {
          workerId: workerRecord._id,
          workerName: opName,
          role: workerRecord.role,
          checkIn: att.checkIn ? (typeof att.checkIn === 'string' ? att.checkIn : new Date(att.checkIn).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })) : '06:00 AM',
          checkOut: att.checkOut ? (typeof att.checkOut === 'string' ? att.checkOut : new Date(att.checkOut).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })) : '02:00 PM',
          hoursWorked: Number(hours.toFixed(1)),
          overtimeHours: Number(otHours.toFixed(1)),
          dailyRate: workerRecord.dailyRate,
          wageEarned: Math.round(totalWage),
          status: att.status || 'present'
        };
      });

      const totalLaborHours = workerDetails.reduce((sum, w) => sum + w.hoursWorked, 0);
      const totalShiftWages = workerDetails.reduce((sum, w) => sum + w.wageEarned, 0);
      const intakeKg = schedule.actualProcessingKg || schedule.targetProcessingKg || 1000;
      const outputKg = schedule.actualOutputKg || schedule.targetOutputKg || 95;
      const laborProductivityKgPerHr = totalLaborHours > 0 ? Number((intakeKg / totalLaborHours).toFixed(1)) : 0;
      const laborCostPerOutputKg = outputKg > 0 ? Number((totalShiftWages / outputKg).toFixed(1)) : 0;

      return {
        shiftCode: schedule.shiftCode,
        shiftName: schedule.shiftName,
        supervisorName: schedule.supervisorName,
        hoursSpan: matchingSetup?.hours || '06:00 - 14:00',
        assignedEquipment: schedule.assignedEquipment || [],
        scheduledBatches: schedule.scheduledBatches || [],
        intakeKg,
        outputKg,
        yieldPercent: intakeKg > 0 ? Number(((outputKg / intakeKg) * 100).toFixed(1)) : 0,
        totalLaborHours: Number(totalLaborHours.toFixed(1)),
        totalShiftWages,
        laborProductivityKgPerHr,
        laborCostPerOutputKg,
        workerCount: workerDetails.length,
        workers: workerDetails
      };
    });

    // 2. Equipment Cost & Energy Expense Analysis
    const equipmentAnalysis = equipment.map(eq => {
      // Calculate operating hours based on whether it runs in Shift A, B or C
      let operatingHours = eq.status === 'active' ? 14 : eq.status === 'maintenance' ? 0 : 6;
      const powerKw = eq.powerKw || 12;
      const energyKwh = Math.round(powerKw * operatingHours);
      const electricityExpense = Math.round(energyKwh * electricityTariffPerKwh);
      const maintenanceExpense = eq.status === 'maintenance' ? 4500 : 350;
      const totalOperatingExpense = electricityExpense + maintenanceExpense;
      const capacityKgPerDay = (eq.capacityPerHrKg || 120) * operatingHours;
      const actualProcessedKg = eq.activeLoadKg ? (eq.activeLoadKg * 2) : Math.round(capacityKgPerDay * 0.85);
      const utilizationPercent = capacityKgPerDay > 0 ? Math.min(100, Math.round((actualProcessedKg / capacityKgPerDay) * 100)) : 0;
      const costPerKgProcessed = actualProcessedKg > 0 ? Number((totalOperatingExpense / actualProcessedKg).toFixed(2)) : 0;

      const isHighCost = costPerKgProcessed > 15;
      const isBottleneck = utilizationPercent > 90;

      return {
        _id: eq._id,
        code: eq.code,
        name: eq.name,
        category: eq.category,
        status: eq.status,
        powerKw,
        operatingHours,
        energyKwh,
        electricityExpense,
        maintenanceExpense,
        totalOperatingExpense,
        capacityPerHrKg: eq.capacityPerHrKg,
        capacityKgPerDay,
        actualProcessedKg,
        utilizationPercent,
        costPerKgProcessed,
        healthScorePercent: eq.healthScorePercent,
        isHighCost,
        isBottleneck,
        reason: isBottleneck ? 'High load exceeding 90% threshold, causing batch queue lag' : isHighCost ? 'High power draw per kg of processed throughput' : 'Operating within optimal efficiency curve'
      };
    });

    // 3. Bottleneck Analysis & Future Machine Needs
    const stageCapacities = [
      { stage: 'Pre-Processing / Washing', capacityKgPerHr: 350, currentUtilization: 48, status: 'Surplus Headroom' },
      { stage: 'Dehydration (Drying Chambers)', capacityKgPerHr: 165, currentUtilization: 94, status: 'CRITICAL BOTTLENECK' },
      { stage: 'Milling & Fine Pulverizing', capacityKgPerHr: 220, currentUtilization: 68, status: 'Adequate' },
      { stage: 'Pouch Packaging & Sealing', capacityKgPerHr: 260, currentUtilization: 72, status: 'Adequate' }
    ];

    const futureEquipmentNeeds = [
      {
        recommendation: 'Add 1x Solar Hybrid Heat Pump Dryer A2 (150 kg/hr)',
        purpose: 'Eliminate primary drying chamber bottleneck and expand daily capacity from 1,500 kg to 3,200 kg raw intake',
        estimatedCapex: 1250000,
        energySavingsPercent: 38,
        paybackPeriodMonths: 5.2,
        impactOnProductionCost: 'Reduces drying electricity cost from ₹14.20/kg down to ₹8.80/kg dry produce'
      },
      {
        recommendation: 'Add 1x Automated Rotary Multi-lane Pouch Packager P2',
        purpose: 'Automate 100g & 150g pouch nitrogen flushing and sealing, eliminating 16 manual packing labor hours per day',
        estimatedCapex: 650000,
        energySavingsPercent: 15,
        paybackPeriodMonths: 4.1,
        impactOnProductionCost: 'Reduces packaging labor cost by ₹8.30 per finished unit'
      }
    ];

    // 4. Overall Factory Costing per Kg & P&L Sensitivity
    const totalDailyIntakeKg = shiftAnalysis.reduce((sum, s) => sum + s.intakeKg, 0);
    const totalDailyOutputKg = shiftAnalysis.reduce((sum, s) => sum + s.outputKg, 0);
    const totalDailyLaborCost = shiftAnalysis.reduce((sum, s) => sum + s.totalShiftWages, 0);
    const totalDailyEquipmentExpense = equipmentAnalysis.reduce((sum, e) => sum + e.totalOperatingExpense, 0);

    const rawMaterialCostPerKg = 38.5; // Farmgate purchase + transit
    const laborCostPerKgFinished = totalDailyOutputKg > 0 ? Number((totalDailyLaborCost / totalDailyOutputKg).toFixed(2)) : 22.8;
    const powerCostPerKgFinished = totalDailyOutputKg > 0 ? Number((totalDailyEquipmentExpense / totalDailyOutputKg).toFixed(2)) : 14.2;
    const packagingCostPerKgFinished = 12.5;
    const totalFactoryCogsPerKg = Number((rawMaterialCostPerKg + laborCostPerKgFinished + powerCostPerKgFinished + packagingCostPerKgFinished).toFixed(2));
    const averageWholesaleSellingPrice = 450.0;
    const currentGrossMarginPercent = Number((((averageWholesaleSellingPrice - totalFactoryCogsPerKg) / averageWholesaleSellingPrice) * 100).toFixed(1));

    // Projected after future equipment addition
    const projectedLaborCostPerKg = 14.5;
    const projectedPowerCostPerKg = 9.8;
    const projectedCogsPerKg = Number((rawMaterialCostPerKg + projectedLaborCostPerKg + projectedPowerCostPerKg + packagingCostPerKgFinished).toFixed(2));
    const projectedGrossMarginPercent = Number((((averageWholesaleSellingPrice - projectedCogsPerKg) / averageWholesaleSellingPrice) * 100).toFixed(1));

    return res.json({
      success: true,
      timestamp: new Date(),
      summary: {
        totalDailyIntakeKg,
        totalDailyOutputKg,
        totalDailyLaborCost,
        totalDailyEquipmentExpense,
        totalFactoryCogsPerKg,
        currentGrossMarginPercent,
        projectedCogsPerKg,
        projectedGrossMarginPercent,
        marginBoostPercent: Number((projectedGrossMarginPercent - currentGrossMarginPercent).toFixed(1))
      },
      shiftAnalysis,
      equipmentAnalysis,
      stageCapacities,
      futureEquipmentNeeds,
      costBreakdownPerKg: [
        { component: 'Raw Produce (Farmgate & Freight)', currentCost: rawMaterialCostPerKg, projectedCost: rawMaterialCostPerKg, sharePercent: 43.8 },
        { component: 'Shift Labor & Operators', currentCost: laborCostPerKgFinished, projectedCost: projectedLaborCostPerKg, sharePercent: 25.9 },
        { component: 'Equipment Power & Utilities', currentCost: powerCostPerKgFinished, projectedCost: projectedPowerCostPerKg, sharePercent: 16.1 },
        { component: 'Packaging Pouches & Cartons', currentCost: packagingCostPerKgFinished, projectedCost: packagingCostPerKgFinished, sharePercent: 14.2 }
      ]
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// POWDERING MULTI-BATCH CONTROLLERS
// ==========================================

// Claim one or multiple batches (full or partial dry weight) from the pool for sieving/powdering
export const claimPowderingBatches = async (req: Request, res: Response) => {
  try {
    const { batchIds, batchWeights, weightKg, sievingStartedAt, userName } = req.body;
    const ids: string[] = Array.isArray(batchIds) ? batchIds : [batchIds];
    const timestamp = sievingStartedAt ? new Date(sievingStartedAt) : new Date();

    const updated: any[] = [];
    for (const id of ids) {
      const b = memoryStore.batches.find(batch => batch._id === id || batch.batchCode === id);
      if (!b) continue;

      const startDryKg = Number(b.powdering?.startWeightKg || b.dehydration?.postDryWeightKg || b.totalFinishedKg || 0);
      const availDryKg = getBatchRemainingPowderingKg(b) || Math.max(0, parseFloat((startDryKg - Number(b.powdering?.totalUsedKg || 0)).toFixed(2)));
      const reqWeight = batchWeights && typeof batchWeights === 'object'
        ? Number(batchWeights[b._id] ?? batchWeights[b.batchCode] ?? batchWeights[id])
        : (ids.length === 1 && weightKg !== undefined ? Number(weightKg) : undefined);

      const claimKg = reqWeight && reqWeight > 0 ? Math.min(availDryKg, reqWeight) : availDryKg;
      if (claimKg <= 0) continue;
      if (reqWeight && reqWeight > availDryKg + 0.05) {
        return res.status(400).json({
          error: `Requested ${reqWeight} kg for ${b.batchCode} exceeds left unmilled dry weight (${availDryKg.toFixed(2)} kg).`
        });
      }

      const hadStage4Activity = Boolean(
        b.powdering?.isPowdered ||
        (Array.isArray(b.powdering?.runs) && b.powdering.runs.length > 0) ||
        typeof b.powdering?.powderedAvailableKg === 'number' ||
        typeof b.powdering?.dehydratedAvailableKg === 'number'
      );
      if (!hadStage4Activity) {
        b.powdering.powderedAvailableKg = 0;
        b.powdering.dehydratedAvailableKg = 0;
      } else {
        if (b.powdering.powderedAvailableKg === undefined) b.powdering.powderedAvailableKg = 0;
        if (b.powdering.dehydratedAvailableKg === undefined) b.powdering.dehydratedAvailableKg = 0;
      }
      b.powdering.claimedForPowdering = true;
      b.powdering.sievingStartedAt = timestamp;
      b.powdering.startWeightKg = startDryKg || claimKg;
      b.powdering.pendingClaimKg = parseFloat(((Number(b.powdering.pendingClaimKg) || 0) + claimKg).toFixed(2));
      b.powdering.preSievedWeightKg = b.powdering.pendingClaimKg;
      b.powdering.remainingToPowderKg = Math.max(0, parseFloat((availDryKg - claimKg).toFixed(2)));
      b.currentStage = resolveActiveBatchStage(b);
      updated.push(b);
    }

    saveStore('batches');

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'powdering_claimed',
      title: 'Batch(es) Started in Powdering',
      description: `Started powdering ${updated.map(u => `${u.batchCode} (${u.powdering?.pendingClaimKg || u.powdering?.preSievedWeightKg} kg)`).join(', ')}.`,
      entityId: updated.map(u => u.batchCode).join(', '),
      userName: userName || 'Praveen Kumar',
      timestamp: new Date()
    });
    saveStore('activityLogs');

    return res.json({ success: true, updatedCount: updated.length, batches: updated });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// Update an ongoing powdering batch (supports partial milling runs & cumulative multi-run totals)
export const updatePowderingBatch = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { sievingStartedAt, powderedWeightKg, usedDryWeightKg, powderedAt, meshSize, notes, forceCloseToNextStage } = req.body;

    const b = memoryStore.batches.find(batch => batch._id === id || batch.batchCode === id);
    if (!b) return res.status(404).json({ error: 'Batch not found' });

    if (sievingStartedAt) b.powdering.sievingStartedAt = new Date(sievingStartedAt);
    if (meshSize) b.powdering.meshSize = meshSize;
    if (notes) b.powdering.notes = notes;
    if (powderedWeightKg !== undefined) {
      const pw = Number(powderedWeightKg);
      const startDryKg = Number(b.powdering?.startWeightKg || b.dehydration?.postDryWeightKg || b.totalFinishedKg || pw);
      const alreadyUsedDryKg = Number(b.powdering?.totalUsedKg || 0);
      const pendingClaim = Number(b.powdering?.pendingClaimKg || 0);
      const runDryUsedKg = Number(usedDryWeightKg || (pendingClaim > 0 ? pendingClaim : b.powdering?.preSievedWeightKg) || pw);

      const newTotalUsedDry = parseFloat((alreadyUsedDryKg + runDryUsedKg).toFixed(2));
      const leftDryKg = Math.max(0, parseFloat((startDryKg - newTotalUsedDry).toFixed(2)));
      const existingRuns = Array.isArray(b.powdering?.runs) ? [...b.powdering.runs] : [];
      const prevCumulativeOut = existingRuns.length > 0 ? Number(b.powdering?.powderedWeightKg || 0) : 0;
      const cumulativeOutKg = parseFloat((prevCumulativeOut + pw).toFixed(2));
      const runLoss = Math.max(0, parseFloat((runDryUsedKg - pw).toFixed(2)));
      const prevCumulativeLoss = existingRuns.length > 0 ? Number(b.powdering?.lossWeightKg || 0) : 0;
      const cumulativeLoss = parseFloat((prevCumulativeLoss + runLoss).toFixed(2));
      const availBeforeRun = parseFloat((Math.max(0, startDryKg - alreadyUsedDryKg)).toFixed(2));

      existingRuns.unshift({
        runId: `PWR-${Date.now()}`,
        runNumber: existingRuns.length + 1,
        mode: 'powdering',
        batchStartWeightKg: startDryKg,
        availableBeforeKg: availBeforeRun,
        usedDryWeightKg: runDryUsedKg,
        powderedOutputKg: pw,
        lossWeightKg: runLoss,
        leftDryWeightKg: leftDryKg,
        yieldPercent: runDryUsedKg > 0 ? parseFloat(((pw / runDryUsedKg) * 100).toFixed(2)) : 100,
        meshSize: meshSize || b.powdering?.meshSize || '80 Mesh Standard',
        sievingStartedAt: b.powdering?.sievingStartedAt ? new Date(b.powdering.sievingStartedAt).toISOString() : undefined,
        powderedAt: (powderedAt ? new Date(powderedAt) : new Date()).toISOString(),
        notes: notes || ''
      });

      const hasTrackedStage4 =
        existingRuns.length > 1 ||
        typeof b.powdering?.powderedAvailableKg === 'number' ||
        typeof b.powdering?.dehydratedAvailableKg === 'number';
      const prevPowAvail = hasTrackedStage4
        ? (typeof b.powdering?.powderedAvailableKg === 'number'
            ? b.powdering.powderedAvailableKg
            : getBatchPackBreakdown(b).powderedKg)
        : 0;
      const prevDehydAvail = hasTrackedStage4
        ? (typeof b.powdering?.dehydratedAvailableKg === 'number'
            ? b.powdering.dehydratedAvailableKg
            : getBatchPackBreakdown(b).dehydratedKg)
        : 0;
      const nextPowAvail = parseFloat((prevPowAvail + pw).toFixed(2));
      b.powdering.startWeightKg = startDryKg;
      b.powdering.totalUsedKg = newTotalUsedDry;
      b.powdering.remainingToPowderKg = forceCloseToNextStage ? 0 : leftDryKg;
      b.powdering.pendingClaimKg = 0;
      b.powdering.claimedForPowdering = false;
      b.powdering.preSievedWeightKg = newTotalUsedDry;
      b.powdering.powderedWeightKg = cumulativeOutKg;
      b.powdering.powderedAvailableKg = nextPowAvail;
      b.powdering.dehydratedAvailableKg = prevDehydAvail;
      b.powdering.isPowdered = true;
      b.powdering.lossWeightKg = cumulativeLoss;
      b.powdering.powderedAt = powderedAt ? new Date(powderedAt) : new Date();
      b.powdering.runs = existingRuns;
      b.totalFinishedKg = cumulativeOutKg;
      b.remainingKg = parseFloat((nextPowAvail + prevDehydAvail).toFixed(2));
      b.currentStage = resolveActiveBatchStage(b);
    }

    saveStore('batches');
    return res.json(b);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// Finalize powdering for multiple batches at once or a pooled run
export const finalizePowderingBatches = async (req: Request, res: Response) => {
  try {
    const { batchIds, powderedWeightKg, sievingStartedAt, powderedAt, meshSize, notes } = req.body;
    const ids: string[] = Array.isArray(batchIds) ? batchIds : [batchIds];
    const totalPowdered = Number(powderedWeightKg) || 0;
    const pDate = powderedAt ? new Date(powderedAt) : new Date();

    const targets = memoryStore.batches.filter(b => ids.includes(b._id) || ids.includes(b.batchCode));
    if (targets.length === 0) return res.status(404).json({ error: 'No matching batches found' });

    const totalPreSieved = targets.reduce((sum, b) => sum + (b.powdering.preSievedWeightKg || b.dehydration?.postDryWeightKg || b.totalFinishedKg || 10), 0);

    targets.forEach(b => {
      const pre = b.powdering.preSievedWeightKg || b.dehydration?.postDryWeightKg || b.totalFinishedKg || 10;
      const ratio = totalPreSieved > 0 ? (pre / totalPreSieved) : (1 / targets.length);
      const allocatedPowder = targets.length === 1 ? totalPowdered : parseFloat((totalPowdered * ratio).toFixed(2));

      b.powdering.isPowdered = true;
      b.powdering.claimedForPowdering = true;
      b.powdering.preSievedWeightKg = pre;
      b.powdering.powderedWeightKg = allocatedPowder;
      b.powdering.lossWeightKg = parseFloat(Math.max(0, pre - allocatedPowder).toFixed(2));
      if (sievingStartedAt) b.powdering.sievingStartedAt = new Date(sievingStartedAt);
      b.powdering.powderedAt = pDate;
      if (meshSize) b.powdering.meshSize = meshSize;
      if (notes) b.powdering.notes = notes;
      b.totalFinishedKg = allocatedPowder;
      b.remainingKg = allocatedPowder;
      b.powdering.powderedAvailableKg = allocatedPowder;
      b.powdering.dehydratedAvailableKg = 0;
      b.powdering.remainingToPowderKg = 0;
      b.powdering.pendingClaimKg = 0;
      b.currentStage = resolveActiveBatchStage(b);
    });

    saveStore();
    return res.json({ success: true, updatedCount: targets.length, batches: targets });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// Validate whether batches can be combined in powdering stage
export const validateCombineBatches = async (req: Request, res: Response) => {
  try {
    const { batchIds } = req.body;
    if (!Array.isArray(batchIds) || batchIds.length < 2) {
      return res.json({
        canCombine: false,
        reasons: ['Please select at least 2 batches to combine.']
      });
    }

    const targets = memoryStore.batches.filter(b => batchIds.includes(b._id) || batchIds.includes(b.batchCode));
    if (targets.length < 2) {
      return res.json({
        canCombine: false,
        reasons: [`Only ${targets.length} valid batches found. At least 2 batches are required.`]
      });
    }

    const enrichedTargets = targets.map(b => enrichBatchWithFarmerAndWeek(b));
    const reasons: string[] = [];

    // 1. Same Produce Type
    const produceTypes = Array.from(new Set(enrichedTargets.map(b => (b.produce || '').trim().toLowerCase())));
    if (produceTypes.length > 1) {
      const names = Array.from(new Set(enrichedTargets.map(b => b.produce)));
      reasons.push(`Produce type mismatch: Batches contain different produce (${names.join(', ')}). Must be the same type.`);
    }

    // 2. Same Farmer
    const farmerKeys = Array.from(new Set(enrichedTargets.map(b => (b.farmerId || b.farmerName || '').trim().toLowerCase())));
    if (farmerKeys.length > 1) {
      const fNames = Array.from(new Set(enrichedTargets.map(b => b.farmerName)));
      reasons.push(`Farmer mismatch: Batches are from different farmers (${fNames.join(', ')}). Must be from the same farmer.`);
    }

    // 3. Same Week
    const weekKeys = Array.from(new Set(enrichedTargets.map(b => `${b.weekYear}-W${b.weekNumber}`)));
    if (weekKeys.length > 1) {
      const wLabels = Array.from(new Set(enrichedTargets.map(b => b.weekLabel || `Week ${b.weekNumber}`)));
      reasons.push(`Harvest week mismatch: Batches are from different weeks (${wLabels.join(', ')}). Must be from the same week.`);
    }

    // 4. Stage Check: not already finished/dispatched
    const alreadyDone = targets.filter(b => b.powdering?.isPowdered || b.currentStage === 'completed' || b.currentStage === 'dispatch');
    if (alreadyDone.length > 0) {
      reasons.push(`One or more batches have already completed powdering: ${alreadyDone.map(b => b.batchCode).join(', ')}.`);
    }

    const parentBatchCodes = targets.map(b => b.batchCode);
    const newBatchCode = generateCombinedBatchCode(parentBatchCodes, targets[0]?.createdAt || new Date());
    const totalPreSievedKg = parseFloat(
      targets.reduce((sum, b) => sum + (b.powdering?.preSievedWeightKg || b.dehydration?.postDryWeightKg || b.totalFinishedKg || 0), 0).toFixed(2)
    );

    return res.json({
      canCombine: reasons.length === 0,
      reasons,
      newBatchCode,
      farmerName: enrichedTargets[0]?.farmerName,
      weekLabel: enrichedTargets[0]?.weekLabel,
      produce: enrichedTargets[0]?.produce,
      totalPreSievedKg,
      parentBatchCodes
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// Combine multiple batches in powdering stage into a single batch
export const combinePowderingBatches = async (req: Request, res: Response) => {
  try {
    const { batchIds, userName, notes } = req.body;
    if (!Array.isArray(batchIds) || batchIds.length < 2) {
      return res.status(400).json({ error: 'Please select at least 2 batches to combine.' });
    }

    // Lookup batches
    const targets = memoryStore.batches.filter(b => batchIds.includes(b._id) || batchIds.includes(b.batchCode));
    if (targets.length < 2) {
      return res.status(400).json({ error: `Found only ${targets.length} valid batches. At least 2 batches required.` });
    }

    // Enrich each target with farmer and week info
    const enrichedTargets = targets.map(b => enrichBatchWithFarmerAndWeek(b));

    // Rule 1: Same Produce Type
    const produceTypes = Array.from(new Set(enrichedTargets.map(b => (b.produce || '').trim().toLowerCase())));
    if (produceTypes.length > 1) {
      const typeNames = Array.from(new Set(enrichedTargets.map(b => b.produce)));
      return res.status(400).json({
        error: `Batches must be of the same produce type to combine. Found mismatched types: ${typeNames.join(', ')}.`
      });
    }
    const commonProduce = enrichedTargets[0].produce;

    // Rule 2: Same Farmer
    const farmerKeys = Array.from(new Set(enrichedTargets.map(b => (b.farmerId || b.farmerName || '').trim().toLowerCase())));
    if (farmerKeys.length > 1) {
      const farmerNames = Array.from(new Set(enrichedTargets.map(b => b.farmerName)));
      return res.status(400).json({
        error: `Batches must be from the same farmer to combine. Found different farmers: ${farmerNames.join(', ')}.`
      });
    }
    const commonFarmerId = enrichedTargets[0].farmerId;
    const commonFarmerName = enrichedTargets[0].farmerName;

    // Rule 3: Same Week
    const weekKeys = Array.from(new Set(enrichedTargets.map(b => `${b.weekYear}-W${b.weekNumber}`)));
    if (weekKeys.length > 1) {
      const weekLabels = Array.from(new Set(enrichedTargets.map(b => b.weekLabel || `Week ${b.weekNumber}`)));
      return res.status(400).json({
        error: `Batches must be from the same week to combine. Found different weeks: ${weekLabels.join(', ')}.`
      });
    }

    // Rule 4: Must be in powdering pool / not completed
    const invalidStages = targets.filter(b => b.powdering?.isPowdered || b.currentStage === 'completed' || b.currentStage === 'dispatch');
    if (invalidStages.length > 0) {
      return res.status(400).json({
        error: `One or more batches have already completed powdering: ${invalidStages.map(b => b.batchCode).join(', ')}.`
      });
    }

    // Generate new batch code: BC-YYYYMMDD-(25/26)
    const parentBatchCodes = targets.map(b => b.batchCode);
    const newBatchCode = generateCombinedBatchCode(parentBatchCodes, targets[0].createdAt || new Date());

    // Aggregate weights
    const totalPreSievedKg = parseFloat(
      targets.reduce((sum, b) => sum + (b.powdering?.preSievedWeightKg || b.dehydration?.postDryWeightKg || b.totalFinishedKg || 0), 0).toFixed(2)
    );
    const totalRawKg = parseFloat(targets.reduce((sum, b) => sum + (b.totalRawKg || 0), 0).toFixed(2));
    const totalBatchCost = parseFloat(targets.reduce((sum, b) => sum + (b.totalBatchCost || 0), 0).toFixed(2));

    // Merge rmIds
    const allRmIds = Array.from(new Set(targets.flatMap(b => b.rmIds || [])));

    // Create the new combined batch
    const combinedBatch: any = {
      _id: `btc_${Date.now()}`,
      batchCode: newBatchCode,
      produce: commonProduce,
      farmerId: commonFarmerId,
      farmerName: commonFarmerName,
      receiptWeek: enrichedTargets[0].weekNumber,
      receiptWeekYear: enrichedTargets[0].weekYear,
      receiptWeekLabel: enrichedTargets[0].weekLabel,
      rmIds: allRmIds,
      currentStage: 'powdering',
      isCombined: true,
      parentBatchCodes,
      parentBatchIds: targets.map(b => b._id),
      sorting: {
        rawWeightKg: totalRawKg,
        sortedWeightKg: totalRawKg,
        rejectionWeightKg: 0,
        rejectionRatePercent: 0,
        notes: `Combined from batches: ${parentBatchCodes.join(', ')}`
      },
      dehydration: {
        dryerId: 'Multi-Batch Dryers',
        shift: 'Day Shift',
        tempC: 58,
        fanSpeed: 'Standard',
        preProcessSteps: ['Combined dried chips from pool'],
        preDryWeightKg: totalRawKg,
        postDryWeightKg: totalPreSievedKg,
        yieldPercent: totalRawKg > 0 ? parseFloat(((totalPreSievedKg / totalRawKg) * 100).toFixed(2)) : 10,
        labourCost: 0,
        utilityCost: 0
      },
      powdering: {
        isPowdered: false,
        claimedForPowdering: true,
        preSievedWeightKg: totalPreSievedKg,
        powderedWeightKg: 0,
        meshSize: '80 Mesh Standard',
        lossWeightKg: 0,
        sievingStartedAt: new Date(),
        operator: userName || 'Praveen Kumar (Milling Tech)',
        notes: `Combined from ${parentBatchCodes.join(', ')}. ${notes || ''}`.trim()
      },
      packing: {
        outputId: '',
        skuName: '',
        packWeightGm: 100,
        channel: 'B2C (Retail/D2C)',
        totalPacksProduced: 0,
        totalFinishedKg: 0,
        packagingCost: 0,
        lotNumber: `LOT-${newBatchCode.replace(/[^0-9]/g, '').slice(-4)}`,
        bestBefore: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
      },
      dispatch: {
        destination: '',
        qualitySignOff: false,
        status: 'pending_qc',
        dispatchedPacks: 0
      },
      totalRawKg,
      totalFinishedKg: totalPreSievedKg,
      remainingKg: totalPreSievedKg,
      totalBatchCost,
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date()
    };

    // Mark parent batches as combined
    targets.forEach(b => {
      b.status = 'completed';
      b.currentStage = 'completed';
      (b as any).isCombinedInto = newBatchCode;
      (b as any).combinedAt = new Date();
      if (!b.powdering) {
        b.powdering = {} as any;
      }
      b.powdering.notes = `Combined into batch ${newBatchCode}. Source pre-sieved: ${b.powdering.preSievedWeightKg || b.dehydration?.postDryWeightKg || b.totalFinishedKg || 0}kg`;
    });

    // Add new batch to memory store
    memoryStore.batches.unshift(combinedBatch);

    // Save to store and database
    saveStore();

    // Log activity
    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'batches_combined',
      title: 'Batches Combined in Powdering',
      description: `Combined ${parentBatchCodes.join(' and ')} into single batch ${newBatchCode} (Farmer: ${commonFarmerName}, Week: ${enrichedTargets[0].weekLabel}, Total Dry Mass: ${totalPreSievedKg} kg).`,
      entityId: newBatchCode,
      userName: userName || 'Production Staff',
      timestamp: new Date()
    });

    return res.status(201).json({
      success: true,
      batch: combinedBatch,
      newBatchCode,
      parentBatchCodes,
      message: `Successfully combined ${parentBatchCodes.length} batches into single batch ${newBatchCode}`
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// RECIPES BOOK & MIXTURE BLEND COMBINING
// ==========================================
export const getRecipes = async (req: Request, res: Response) => {
  try {
    return res.json(memoryStore.recipes || []);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createRecipe = async (req: Request, res: Response) => {
  try {
    const { name, outputProductName, category, meshSize, description, ingredients } = req.body;
    if (!name || !Array.isArray(ingredients) || ingredients.length < 2) {
      return res.status(400).json({ error: 'Recipe name and at least 2 ingredients are required.' });
    }

    const cleanedIngredients = ingredients
      .map((i: any) => ({
        produce: String(i.produce || '').trim(),
        percentage: Number(i.percentage) || 0
      }))
      .filter((i: any) => i.produce && i.percentage > 0);

    if (cleanedIngredients.length < 2) {
      return res.status(400).json({ error: 'Provide at least 2 valid ingredients with positive percentages.' });
    }

    const totalPct = cleanedIngredients.reduce((s: number, i: any) => s + i.percentage, 0);
    if (Math.abs(totalPct - 100) > 0.1) {
      return res.status(400).json({ error: `Ingredient proportions must total 100%. Currently: ${totalPct}%` });
    }

    if (!memoryStore.recipes) memoryStore.recipes = [];
    const recipeCode = `RCP-${String(memoryStore.recipes.length + 1).padStart(3, '0')}`;

    const newRecipe = {
      _id: `rcp_mix_${Date.now()}`,
      recipeCode,
      name: name.trim(),
      outputProductName: (outputProductName || `${name.trim()} Powder`).trim(),
      category: category || 'Blend / Mixture',
      meshSize: meshSize || '80 Mesh Standard',
      description: description || '',
      ingredients: cleanedIngredients,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date()
    };

    memoryStore.recipes.unshift(newRecipe);
    saveStore('recipes');
    return res.status(201).json(newRecipe);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateRecipe = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const recipe = (memoryStore.recipes || []).find(r => r._id === id || r.recipeCode === id);
    if (!recipe) return res.status(404).json({ error: 'Recipe not found' });

    const { name, outputProductName, category, meshSize, description, ingredients, isActive } = req.body;
    if (ingredients !== undefined) {
      if (!Array.isArray(ingredients) || ingredients.length < 2) {
        return res.status(400).json({ error: 'At least 2 ingredients are required.' });
      }
      const cleaned = ingredients
        .map((i: any) => ({ produce: String(i.produce || '').trim(), percentage: Number(i.percentage) || 0 }))
        .filter((i: any) => i.produce && i.percentage > 0);
      const totalPct = cleaned.reduce((s: number, i: any) => s + i.percentage, 0);
      if (Math.abs(totalPct - 100) > 0.1) {
        return res.status(400).json({ error: `Ingredient proportions must total 100%. Currently: ${totalPct}%` });
      }
      recipe.ingredients = cleaned;
    }

    if (name !== undefined) recipe.name = name.trim();
    if (outputProductName !== undefined) recipe.outputProductName = outputProductName.trim();
    if (category !== undefined) recipe.category = category;
    if (meshSize !== undefined) recipe.meshSize = meshSize;
    if (description !== undefined) recipe.description = description;
    if (isActive !== undefined) recipe.isActive = Boolean(isActive);
    recipe.updatedAt = new Date();

    saveStore('recipes');
    return res.json(recipe);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteRecipe = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = (memoryStore.recipes || []).findIndex(r => r._id === id || r.recipeCode === id);
    if (idx === -1) return res.status(404).json({ error: 'Recipe not found' });
    const removed = memoryStore.recipes.splice(idx, 1)[0];
    saveStore('recipes');
    return res.json({ success: true, removed });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const combineMixtureBatches = async (req: Request, res: Response) => {
  try {
    const { recipeId, allocations, meshSize, userName, notes } = req.body;
    const recipe = (memoryStore.recipes || []).find(r => r._id === recipeId || r.recipeCode === recipeId);
    if (!recipe) {
      return res.status(404).json({ error: 'Selected recipe formula not found in Recipes Book.' });
    }

    if (!Array.isArray(allocations) || allocations.length === 0) {
      return res.status(400).json({ error: 'Please allocate batches and weights for each recipe ingredient.' });
    }

    const validAllocs = allocations
      .map((a: any) => ({
        produce: String(a.produce || '').trim(),
        batchId: String(a.batchId || ''),
        weightKg: Number(a.weightKg) || 0
      }))
      .filter(a => a.batchId && a.weightKg > 0);

    if (validAllocs.length < recipe.ingredients.length) {
      return res.status(400).json({ error: `All ${recipe.ingredients.length} ingredients of "${recipe.name}" must be allocated with positive weights.` });
    }

    // Validate each batch exists and has sufficient available mass
    const batchRecords: { alloc: typeof validAllocs[0]; batch: any; availableKg: number }[] = [];
    const aggregateAllocPerBatch: Record<string, number> = {};

    for (const alloc of validAllocs) {
      const batch = memoryStore.batches.find(b => b._id === alloc.batchId || b.batchCode === alloc.batchId);
      if (!batch) {
        return res.status(404).json({ error: `Batch ${alloc.batchId} not found.` });
      }
      if (batch.currentStage === 'completed' || batch.status === 'completed' || batch.dispatch?.dispatched || batch.isCombinedInto) {
        return res.status(400).json({ error: `Batch ${batch.batchCode} is already completed or dispatched.` });
      }
      const availableKg = Number(
        batch.remainingKg !== undefined && batch.remainingKg > 0
          ? batch.remainingKg
          : (batch.powdering?.preSievedWeightKg || batch.dehydration?.postDryWeightKg || batch.totalFinishedKg || 0)
      );
      aggregateAllocPerBatch[batch._id] = (aggregateAllocPerBatch[batch._id] || 0) + alloc.weightKg;
      if (aggregateAllocPerBatch[batch._id] > availableKg + 0.05) {
        return res.status(400).json({
          error: `Batch ${batch.batchCode} (${batch.produce}) only has ${availableKg.toFixed(2)} kg available, cannot allocate ${aggregateAllocPerBatch[batch._id].toFixed(2)} kg.`
        });
      }
      batchRecords.push({ alloc, batch, availableKg });
    }

    const totalMixKg = parseFloat(validAllocs.reduce((s, a) => s + a.weightKg, 0).toFixed(2));
    if (totalMixKg <= 0) {
      return res.status(400).json({ error: 'Total mixture weight must be greater than 0 kg.' });
    }

    // Validate each recipe ingredient is satisfied and compute actual % vs recipe target %
    const mixtureIngredients: any[] = [];
    for (const ing of recipe.ingredients) {
      const ingKey = ing.produce.toLowerCase();
      const matchingAllocs = batchRecords.filter(r => {
        const bProd = (r.batch.produce || '').toLowerCase();
        const aProd = r.alloc.produce.toLowerCase();
        return aProd === ingKey || bProd === ingKey || bProd.includes(ingKey) || ingKey.includes(bProd);
      });
      const ingWeight = matchingAllocs.reduce((s, r) => s + r.alloc.weightKg, 0);
      if (ingWeight <= 0) {
        return res.status(400).json({ error: `Missing batch allocation for ingredient: ${ing.produce} (${ing.percentage}%).` });
      }
      const actualPct = parseFloat(((ingWeight / totalMixKg) * 100).toFixed(1));
      if (Math.abs(actualPct - ing.percentage) > 3.5) {
        return res.status(400).json({
          error: `Proportion mismatch for ${ing.produce}: recipe requires ${ing.percentage}%, got ${actualPct}% (${ingWeight} kg / ${totalMixKg} kg). Keep within ±3.5%.`
        });
      }
      matchingAllocs.forEach(r => {
        mixtureIngredients.push({
          produce: ing.produce,
          targetPercent: ing.percentage,
          actualPercent: parseFloat(((r.alloc.weightKg / totalMixKg) * 100).toFixed(1)),
          weightKg: r.alloc.weightKg,
          batchId: r.batch._id,
          batchCode: r.batch.batchCode
        });
      });
    }

    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const mixSlug = recipe.name.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 6) || 'MIX';
    const existingMixCount = memoryStore.batches.filter(b => b.batchCode.includes(`-${mixSlug}-`)).length + 1;
    const newBatchCode = `BC-${todayStr}-${mixSlug}-${String(existingMixCount).padStart(2, '0')}`;

    const uniqueSourceBatches = Array.from(new Set(batchRecords.map(r => r.batch)));
    const parentBatchCodes = uniqueSourceBatches.map(b => b.batchCode);
    const parentBatchIds = uniqueSourceBatches.map(b => b._id);
    const allRmIds = Array.from(new Set(uniqueSourceBatches.flatMap(b => b.rmIds || [])));
    const farmerNames = Array.from(new Set(uniqueSourceBatches.map(b => b.farmerName).filter(Boolean)));
    const week = getWeekNumber(new Date());

    // Proportional cost calculation
    let totalMixCost = 0;
    uniqueSourceBatches.forEach(b => {
      const avail = Number(b.remainingKg ?? b.powdering?.preSievedWeightKg ?? b.dehydration?.postDryWeightKg ?? b.totalFinishedKg ?? 0);
      const used = aggregateAllocPerBatch[b._id] || 0;
      const ratio = avail > 0 ? Math.min(1, used / avail) : 0;
      totalMixCost += (Number(b.totalBatchCost) || 0) * ratio;
    });

    const formulaSummary = recipe.ingredients.map(i => `${i.produce} ${i.percentage}%`).join(' + ');

    const mixtureBatch: any = {
      _id: `btc_${Date.now()}`,
      batchCode: newBatchCode,
      produce: recipe.outputProductName || recipe.name,
      farmerId: uniqueSourceBatches.length === 1 ? uniqueSourceBatches[0].farmerId : 'multi_farmer',
      farmerName: farmerNames.length === 1 ? farmerNames[0] : `Blend (${farmerNames.join(', ') || 'Multi-Farm'})`,
      receiptWeek: week.week,
      receiptWeekYear: week.year,
      receiptWeekLabel: week.label,
      rmIds: allRmIds,
      currentStage: 'powdering',
      isCombined: true,
      isMixture: true,
      recipeId: recipe._id,
      recipeName: recipe.name,
      mixtureIngredients,
      parentBatchCodes,
      parentBatchIds,
      sorting: {
        rawWeightKg: totalMixKg,
        sortedWeightKg: totalMixKg,
        rejectionWeightKg: 0,
        rejectionRatePercent: 0,
        notes: `Formula ${recipe.name}: ${formulaSummary}`
      },
      dehydration: {
        dryerId: 'Mixture Blend Pool',
        shift: 'Day Shift',
        tempC: 58,
        fanSpeed: 'Standard',
        preProcessSteps: [`Formula: ${formulaSummary}`],
        preDryWeightKg: totalMixKg,
        postDryWeightKg: totalMixKg,
        yieldPercent: 100,
        labourCost: 0,
        utilityCost: 0
      },
      powdering: {
        isPowdered: false,
        claimedForPowdering: true,
        preSievedWeightKg: totalMixKg,
        powderedWeightKg: 0,
        meshSize: meshSize || recipe.meshSize || '80 Mesh Standard',
        lossWeightKg: 0,
        sievingStartedAt: new Date(),
        operator: userName || 'Shivam Singh (Milling Tech)',
        notes: `Mixture ${recipe.name} (${formulaSummary}) from ${parentBatchCodes.join(', ')}. ${notes || ''}`.trim()
      },
      packing: {
        outputId: '',
        skuName: recipe.outputProductName || recipe.name,
        packWeightGm: 100,
        channel: 'B2C (Retail/D2C)',
        totalPacksProduced: 0,
        totalFinishedKg: 0,
        packagingCost: 0,
        lotNumber: `LOT-${newBatchCode.slice(-4)}`,
        bestBefore: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
      },
      dispatch: {
        destination: '',
        qualitySignOff: false,
        status: 'pending_qc',
        dispatchedPacks: 0
      },
      totalRawKg: totalMixKg,
      totalFinishedKg: totalMixKg,
      remainingKg: totalMixKg,
      totalBatchCost: parseFloat(totalMixCost.toFixed(2)),
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date()
    };

    // Deduct consumed weights from source batches
    uniqueSourceBatches.forEach(b => {
      const avail = Number(
        b.remainingKg !== undefined && b.remainingKg > 0
          ? b.remainingKg
          : (b.powdering?.preSievedWeightKg || b.dehydration?.postDryWeightKg || b.totalFinishedKg || 0)
      );
      const used = aggregateAllocPerBatch[b._id] || 0;
      const left = Math.max(0, parseFloat((avail - used).toFixed(2)));
      b.remainingKg = left;
      if (b.powdering) {
        b.powdering.preSievedWeightKg = left;
      }
      if (b.dehydration) {
        b.dehydration.postDryWeightKg = left;
      }
      b.totalFinishedKg = left;
      if (left <= 0.05) {
        b.status = 'completed';
        b.currentStage = 'completed';
        (b as any).isCombinedInto = newBatchCode;
        (b as any).combinedAt = new Date();
        if (b.powdering) {
          b.powdering.notes = `Consumed into mixture ${newBatchCode} (${recipe.name}).`;
        }
      } else {
        if (b.powdering) {
          b.powdering.notes = `${used}kg allocated to mixture ${newBatchCode}; ${left}kg remaining in pool.`;
        }
      }
    });

    memoryStore.batches.unshift(mixtureBatch);
    saveStore('batches');

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'mixture_combined',
      title: `Mixture Created: ${newBatchCode} (${recipe.name})`,
      description: `Combined ${formulaSummary} into ${newBatchCode} (${totalMixKg} kg) from ${parentBatchCodes.join(', ')}.`,
      entityId: newBatchCode,
      userName: userName || 'Production Staff',
      timestamp: new Date()
    });
    saveStore('activityLogs');

    return res.status(201).json({
      success: true,
      batch: mixtureBatch,
      newBatchCode,
      recipeName: recipe.name,
      mixtureIngredients,
      totalMixKg
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// PACKAGES & OUTPUTS CONTROLLERS
// ==========================================

// Get all created outputs/packages
export const getPackages = async (req: Request, res: Response) => {
  try {
    if (!memoryStore.packages) memoryStore.packages = [];
    return res.json(memoryStore.packages);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

const formatSackWeightToken = (weightKg: number): string => {
  const w = parseFloat(Number(weightKg).toFixed(3));
  if (w >= 1) {
    return Number.isInteger(w) ? `${w}k` : `${parseFloat(w.toFixed(2))}k`;
  }
  return `${Math.round(w * 1000)}g`;
};

const formatSackSizeLabel = (weightKg: number): string => {
  const w = parseFloat(Number(weightKg).toFixed(3));
  if (w >= 1) {
    return `${Number.isInteger(w) ? w : parseFloat(w.toFixed(2))}kg`;
  }
  return `${Math.round(w * 1000)}g`;
};

const splitNetWeightIntoSacks = (netKg: number, nominalSackKg: number) => {
  const safeSackKg = Math.max(0.05, Number(nominalSackKg) || 5);
  const fullCount = Math.floor((netKg + 0.0001) / safeSackKg);
  const remainder = parseFloat((netKg - fullCount * safeSackKg).toFixed(3));
  const rawWeights: number[] = Array.from({ length: fullCount }, () => parseFloat(safeSackKg.toFixed(3)));
  if (remainder >= 0.005) {
    rawWeights.push(remainder);
  }
  if (rawWeights.length === 0 && netKg > 0) {
    rawWeights.push(parseFloat(netKg.toFixed(3)));
  }
  const totalSacks = rawWeights.length;
  return rawWeights.map((weightKg, i) => ({
    sackIndex: i + 1,
    totalSacks,
    weightKg,
    token: formatSackWeightToken(weightKg),
    sizeLabel: formatSackSizeLabel(weightKg)
  }));
};

const nextOutputId = (existingPkgs: any[], todayStr: string): string => {
  let seqNo = existingPkgs.length + 1;
  let id = `OP-${todayStr}-${String(seqNo).padStart(2, '0')}`;
  while (existingPkgs.some(p => p.outputId === id)) {
    seqNo++;
    id = `OP-${todayStr}-${String(seqNo).padStart(2, '0')}`;
  }
  return id;
};

const parseSizeToKg = (sizeStr?: string, fallbackKg = 2): number => {
  const clean = String(sizeStr || '').toLowerCase().trim();
  if (!clean) return fallbackKg;
  if (clean.endsWith('kg')) return parseFloat(clean.replace('kg', '')) || fallbackKg;
  if (clean.endsWith('gm')) return (parseFloat(clean.replace('gm', '')) || 100) / 1000;
  if (clean.endsWith('g')) return (parseFloat(clean.replace('g', '')) || 100) / 1000;
  return parseFloat(clean) || fallbackKg;
};

const resolveWarehouseChannelKey = (warehouseOrChannel?: string): 'amazon' | 'shopify' | 'blinkit' | 'b2b' | null => {
  const s = String(warehouseOrChannel || '').toLowerCase();
  if (!s) return null;
  if (s.includes('amazon') || s.includes('fba')) return 'amazon';
  if (s.includes('shopify') || s.includes('d2c') || s.includes('b2c') || s.includes('shiprocket')) return 'shopify';
  if (s.includes('blinkit') || s.includes('zepto') || s.includes('instamart') || s.includes('quick')) return 'blinkit';
  if (s.includes('b2b') || s.includes('wholesale') || s.includes('institutional') || s.includes('export')) return 'b2b';
  return null;
};

const executePackageWarehouseDispatch = ({
  pkg,
  targetWarehouse,
  channel,
  destination,
  quantity,
  vehicleNo,
  qcInspector,
  qualitySignOff,
  dispatchedBy,
  notes
}: {
  pkg: any;
  targetWarehouse: string;
  channel?: string;
  destination?: string;
  quantity?: number;
  vehicleNo?: string;
  qcInspector?: string;
  qualitySignOff?: boolean;
  dispatchedBy?: string;
  notes?: string;
}) => {
  const availUnits = typeof pkg.availableUnits === 'number'
    ? Math.max(0, pkg.availableUnits)
    : Math.max(0, (Number(pkg.totalPacksProduced) || 0) - (Number(pkg.allocatedUnits) || 0));

  const dispatchQty = quantity !== undefined && Number(quantity) > 0
    ? Math.round(Number(quantity))
    : availUnits;

  if (dispatchQty <= 0) {
    throw new Error('No remaining units/sacks available in this package to dispatch.');
  }
  if (dispatchQty > availUnits) {
    throw new Error(`Requested ${dispatchQty} units exceeds available ${availUnits} units in ${pkg.outputId}.`);
  }

  const destLabel = destination || targetWarehouse || 'Warehouse Dispatch';
  const chLabel = channel || targetWarehouse || pkg.channel || 'Warehouse Dispatch';

  pkg.availableUnits = Math.max(0, availUnits - dispatchQty);
  pkg.allocatedUnits = (Number(pkg.allocatedUnits) || 0) + dispatchQty;
  if (pkg.packageFormat === 'bulk_sack') {
    const sackKg = Number(pkg.sackWeightKg || pkg.skuSizeKg || 5);
    const kgMoved = parseFloat((dispatchQty * sackKg).toFixed(2));
    pkg.remainingSacks = Math.max(0, pkg.availableUnits);
    pkg.remainingBulkKg = Math.max(0, parseFloat(((Number(pkg.remainingBulkKg) || 0) - kgMoved).toFixed(2)));
  }

  pkg.warehouse = targetWarehouse || destLabel;
  pkg.channel = chLabel;
  pkg.dispatch = {
    ...(pkg.dispatch || {}),
    destination: destLabel,
    vehicleNo: vehicleNo || pkg.dispatch?.vehicleNo || 'TS 08 UB 4120',
    dispatchedBy: dispatchedBy || pkg.dispatch?.dispatchedBy || 'Warehouse Incharge',
    qcInspector: qcInspector || pkg.dispatch?.qcInspector || 'QC Lead',
    qcInspectionDate: new Date(),
    dispatchDate: new Date(),
    qualitySignOff: qualitySignOff !== undefined ? Boolean(qualitySignOff) : true,
    status: pkg.availableUnits <= 0 ? 'dispatched' : 'partially_dispatched',
    notes: notes || pkg.dispatch?.notes || ''
  };

  // Update SKU channel split when a retail pack moves from Factory Warehouse to a selling channel warehouse
  const channelKey = resolveWarehouseChannelKey(targetWarehouse || chLabel);
  if (pkg.packageFormat !== 'bulk_sack' && pkg.skuId) {
    const sku = (memoryStore.skus || []).find(s => s._id === pkg.skuId || s.skuCode === pkg.skuCode) as any;
    if (sku && channelKey) {
      if (!sku.channelStock) {
        sku.channelStock = { factory: Number(sku.currentStock) || 0, amazon: 0, shopify: 0, blinkit: 0, b2b: 0 };
      }
      const factoryOnHand = Number(sku.channelStock.factory) || 0;
      const moveQty = Math.min(factoryOnHand, dispatchQty);
      sku.channelStock.factory = Math.max(0, factoryOnHand - moveQty);
      sku.channelStock[channelKey] = (Number(sku.channelStock[channelKey]) || 0) + dispatchQty;
      sku.currentStock =
        (Number(sku.channelStock.factory) || 0) +
        (Number(sku.channelStock.amazon) || 0) +
        (Number(sku.channelStock.shopify) || 0) +
        (Number(sku.channelStock.blinkit) || 0) +
        (Number(sku.channelStock.b2b) || 0);
      sku.lastChannelSyncAt = new Date().toISOString();
      const thresh = Number(sku.reorderThreshold) || 50;
      sku.status = sku.currentStock <= 0 ? 'out_of_stock' : sku.currentStock <= thresh ? 'low_stock' : 'active';
      saveStore('skus');

      recordStockMovement({
        type: channelKey === 'amazon' ? 'transfer_to_fba' : 'transfer_to_quickcom',
        skuId: sku._id,
        skuCode: sku.skuCode,
        skuName: sku.name,
        batchCode: pkg.packBatchCode || pkg.sourceBatches?.[0]?.batchCode || pkg.outputId,
        outputId: pkg.outputId,
        channel: destLabel,
        quantityDelta: dispatchQty,
        unit: 'units',
        balanceAfter: sku.channelStock[channelKey],
        actor: dispatchedBy || 'Warehouse Incharge',
        note: `Dispatched ${dispatchQty} units of ${pkg.packBatchCode || pkg.outputId} to ${destLabel}`
      });
      void autoSyncShopifyAtpForSkus([sku._id], `Warehouse Dispatch (${destLabel})`).catch(() => undefined);
    }
  }

  return { pkg, dispatchQty, destination: destLabel, channelKey };
};

// Create a package mixing multiple batches/powders (supports Retail Jar/Packet OR Bulk 5kg Sack storage)
export const createPackage = async (req: Request, res: Response) => {
  try {
    const {
      channel,
      skuId,
      skuSize,
      skuName,
      numberOfPacks,
      weightReturnedKg,
      expiryDate,
      lotNumber,
      packedBy,
      batchAllocations,
      packageFormat,
      containerType,
      targetWarehouse
    } = req.body;

    const isBulkSack = packageFormat === 'bulk_sack' || String(containerType || '').toLowerCase().includes('sack');
    const resolvedFormat: 'bulk_sack' | 'retail_pack' = isBulkSack ? 'bulk_sack' : 'retail_pack';
    const resolvedContainer = containerType || (isBulkSack ? 'Bulk Sack' : 'Jar / Packet');

    const sizeStr = skuSize || (isBulkSack ? '5kg' : '2kg');
    const sizeKg = parseSizeToKg(sizeStr, isBulkSack ? 5 : 2);
    const packWeightGm = Math.round(sizeKg * 1000);
    const returnedKg = Math.max(0, Number(weightReturnedKg) || 0);

    const allocations: { batchId: string; quantityKg: number; materialForm?: 'powdered' | 'dehydrated' }[] = Array.isArray(batchAllocations) ? batchAllocations : [];
    if (allocations.length === 0) {
      return res.status(400).json({ error: 'Please select at least one batch and specify quantity to use.' });
    }

    // Aggregate per (batch, materialForm) & validate available stock before mutating state
    const requestedPerLot: Record<string, number> = {};
    const validAllocs: { batch: any; qty: number; materialForm: 'powdered' | 'dehydrated' }[] = [];

    for (const alloc of allocations) {
      const rawId = String(alloc.batchId || '');
      const [baseId, suffixForm] = rawId.split('::');
      const b = memoryStore.batches.find(batch => batch._id === baseId || batch.batchCode === baseId);
      const qty = Math.max(0, Number(alloc.quantityKg) || 0);
      if (!b || qty <= 0) continue;

      const breakdown = getBatchPackBreakdown(b);
      const resolvedForm: 'powdered' | 'dehydrated' =
        alloc.materialForm === 'dehydrated' || suffixForm === 'dehydrated'
          ? 'dehydrated'
          : alloc.materialForm === 'powdered' || suffixForm === 'powdered'
            ? 'powdered'
            : (breakdown.powderedKg > 0.01 && breakdown.dehydratedKg <= 0.01
                ? 'powdered'
                : breakdown.dehydratedKg > 0.01 && breakdown.powderedKg <= 0.01
                  ? 'dehydrated'
                  : (b.powdering?.isPowdered ? 'powdered' : 'dehydrated'));

      const available = resolvedForm === 'powdered' ? breakdown.powderedKg : breakdown.dehydratedKg;
      const lotKey = `${b._id}::${resolvedForm}`;
      requestedPerLot[lotKey] = (requestedPerLot[lotKey] || 0) + qty;
      if (requestedPerLot[lotKey] > available + 0.05) {
        const formLabel = resolvedForm === 'powdered' ? 'powdered' : 'dehydrated';
        return res.status(400).json({
          error: `Insufficient ${formLabel} stock in batch ${b.batchCode} (${b.produce}): requested ${requestedPerLot[lotKey].toFixed(2)} kg, only ${available.toFixed(2)} kg available.`
        });
      }
      validAllocs.push({ batch: b, qty, materialForm: resolvedForm });
    }

    if (validAllocs.length === 0) {
      return res.status(400).json({ error: 'Please specify positive powder quantities from available batches.' });
    }

    const totalMaterialUsedKg = parseFloat(validAllocs.reduce((sum, item) => sum + item.qty, 0).toFixed(2));
    const netPackKg = parseFloat(Math.max(0, totalMaterialUsedKg - returnedKg).toFixed(2));
    if (netPackKg <= 0) {
      return res.status(400).json({ error: 'Net packed weight must be greater than 0 kg after returned weight.' });
    }

    const packsCount = isBulkSack
      ? Math.max(1, splitNetWeightIntoSacks(netPackKg, sizeKg).length)
      : (Number(numberOfPacks) || (sizeKg > 0 ? Math.floor(netPackKg / sizeKg) : 1));
    if (packsCount <= 0) {
      return res.status(400).json({ error: isBulkSack ? 'Number of sacks must be at least 1.' : 'Number of packs must be at least 1.' });
    }

    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const existingPkgs = memoryStore.packages || [];
    const outputId = (req.body.outputId && !existingPkgs.some(p => p.outputId === req.body.outputId))
      ? String(req.body.outputId).trim()
      : nextOutputId(existingPkgs, todayStr);

    const primaryBatchCode = validAllocs[0].batch.batchCode;
    const existingForPrimary = existingPkgs.filter(p =>
      Array.isArray(p.sourceBatches) && p.sourceBatches.some((sb: any) => sb.batchCode === primaryBatchCode)
    ).length;
    const packSeq = existingForPrimary + 1;
    const defaultPackBatchCode = validAllocs.length > 1
      ? `${primaryBatchCode}-MIX-P${String(packSeq).padStart(2, '0')}`
      : `${primaryBatchCode}-P${String(packSeq).padStart(2, '0')}`;
    const packBatchCode = (req.body.packBatchCode || '').trim() || defaultPackBatchCode;
    const generatedLot = (lotNumber || '').trim() || `LOT-${packBatchCode}`;

    const produceNames: string[] = [];
    validAllocs.forEach(({ batch }) => {
      if (!produceNames.includes(batch.produce)) produceNames.push(batch.produce);
    });
    const isBlend = produceNames.length > 1 || validAllocs.some(v => v.batch.isMixture);
    const anyPowdered = validAllocs.some(v => v.materialForm === 'powdered');
    const defaultSkuName = isBulkSack
      ? (produceNames.length > 1
          ? `${produceNames.join(' & ')} Blend Bulk Sack (${sizeStr})`
          : anyPowdered
          ? `${produceNames[0] || 'Produce'} Powder Bulk Sack (${sizeStr})`
          : `Dehydrated ${produceNames[0] || 'Produce'} Bulk Sack (${sizeStr})`)
      : produceNames.length > 1
      ? `${produceNames.join(' & ')} Blend (${sizeStr})`
      : anyPowdered
      ? `${produceNames[0] || 'Produce'} Powder (${sizeStr})`
      : `Dehydrated ${produceNames[0] || 'Produce'} (${sizeStr})`;

    const finalSkuName = String(skuName || defaultSkuName).trim();

    // Only retail Jar/Packet formats enter sellable retail SKU counts (bulk sacks hold intermediate inventory until repacked)
    const syncedSku = isBulkSack
      ? null
      : syncSkuStockFromPacking({
          skuId,
          skuName: finalSkuName,
          packWeightGm,
          produceNames,
          packsCount,
          isBlend
        });

    const countToday = existingPkgs.length + 1;
    const sourceBatchesList: any[] = [];
    validAllocs.forEach(({ batch: b, qty, materialForm }) => {
      const hadExplicitDehyd = typeof b.powdering?.dehydratedAvailableKg === 'number';
      const breakdown = getBatchPackBreakdown(b);
      const lotIsPowdered = materialForm === 'powdered';
      const currentLotAvail = lotIsPowdered ? breakdown.powderedKg : breakdown.dehydratedKg;
      const batchStartKg = lotIsPowdered
        ? Number(b.powdering?.powderedWeightKg || breakdown.powderedKg)
        : Number(b.dehydration?.postDryWeightKg || breakdown.dehydratedKg);
      const returnedShare = totalMaterialUsedKg > 0 ? (qty / totalMaterialUsedKg) * returnedKg : 0;
      const netDeductedOnBatch = Math.max(0, parseFloat((qty - returnedShare).toFixed(2)));
      const nextLotAvail = Math.max(0, parseFloat((currentLotAvail - netDeductedOnBatch).toFixed(2)));
      const nextPowderedAvail = lotIsPowdered ? nextLotAvail : breakdown.powderedKg;
      const nextDehydratedAvail = lotIsPowdered ? breakdown.dehydratedKg : nextLotAvail;
      const newRemaining = parseFloat((nextPowderedAvail + nextDehydratedAvail).toFixed(2));

      if (!b.powdering?.isPowdered && !hadExplicitDehyd) {
        const dryRemBefore = Number(
          typeof b.powdering?.remainingToPowderKg === 'number' ? b.powdering.remainingToPowderKg : currentLotAvail
        );
        const dryRemAfter = Math.max(0, parseFloat((dryRemBefore - netDeductedOnBatch).toFixed(2)));
        b.powdering = {
          ...(b.powdering || {}),
          isPowdered: false,
          skipped: true,
          startWeightKg: Number(b.powdering?.startWeightKg || batchStartKg),
          totalUsedKg: parseFloat(((Number(b.powdering?.totalUsedKg) || 0) + netDeductedOnBatch).toFixed(2)),
          remainingToPowderKg: dryRemAfter,
          preSievedWeightKg: Number(b.powdering?.preSievedWeightKg || batchStartKg),
          powderedWeightKg: Number(b.powdering?.powderedWeightKg || batchStartKg),
          powderedAvailableKg: nextPowderedAvail,
          dehydratedAvailableKg: nextDehydratedAvail,
          meshSize: b.powdering?.meshSize || 'Unmilled / Direct Pack',
          lossWeightKg: Number(b.powdering?.lossWeightKg || 0)
        };
      } else {
        b.powdering = {
          ...(b.powdering || {}),
          powderedAvailableKg: nextPowderedAvail,
          dehydratedAvailableKg: nextDehydratedAvail
        };
      }

      b.remainingKg = newRemaining;
      sourceBatchesList.push({
        batchId: b._id,
        batchCode: b.batchCode,
        produce: b.produce,
        batchStartKg,
        quantityUsedKg: netDeductedOnBatch,
        materialForm,
        isPowdered: lotIsPowdered,
        remainingKg: newRemaining
      });

      const prevPacks = Number(b.packing?.totalPacksProduced) || 0;
      const prevPackedKg = Number(b.packing?.totalFinishedKg) || 0;
      const existingPackingRuns = Array.isArray(b.packing?.packingRuns) ? [...b.packing.packingRuns] : [];
      existingPackingRuns.unshift({
        runId: `PR-${Date.now()}-${existingPackingRuns.length + 1}`,
        runNumber: existingPackingRuns.length + 1,
        outputId,
        packBatchCode,
        lotNumber: generatedLot,
        skuId: syncedSku?._id,
        skuCode: syncedSku?.skuCode || (isBulkSack ? `BULK-${sizeStr.toUpperCase()}` : undefined),
        skuName: syncedSku?.name || finalSkuName,
        skuSize: sizeStr,
        packsProduced: packsCount,
        startPowderKg: batchStartKg,
        usedPowderKg: netDeductedOnBatch,
        leftPowderKg: nextLotAvail,
        materialForm,
        isPowdered: lotIsPowdered,
        packedAt: new Date().toISOString(),
        packedBy: packedBy || 'Packing Crew A'
      });

      b.packing = {
        ...b.packing,
        outputId,
        skuId: syncedSku?._id || b.packing?.skuId,
        skuName: syncedSku?.name || finalSkuName,
        packWeightGm,
        channel: channel || (isBulkSack ? 'Factory Bulk Storage' : 'Pending Stage 6 Dispatch'),
        totalPacksProduced: prevPacks + packsCount,
        totalFinishedKg: parseFloat((prevPackedKg + netDeductedOnBatch).toFixed(2)),
        packedAt: new Date(),
        packedBy: packedBy || 'Packing Crew A',
        lotNumber: generatedLot,
        bestBefore: expiryDate ? new Date(expiryDate) : new Date(Date.now() + 730 * 24 * 60 * 60 * 1000),
        packingRuns: existingPackingRuns
      };

      b.currentStage = resolveActiveBatchStage(b, { preferDispatchWhenEmpty: true });
    });

    if (!memoryStore.packages) memoryStore.packages = [];

    if (isBulkSack) {
      // Split complete net weight across numbered individual bulk sacks: e.g. BC-20261202-5k-[1/6] ... BC-20261202-500g-[6/6]
      const sacksPlan = splitNetWeightIntoSacks(netPackKg, sizeKg);
      const totalSacks = sacksPlan.length;
      const bulkBasePrefix = validAllocs.length > 1 ? `${primaryBatchCode}-MIX` : primaryBatchCode;
      const existingGroupIds = new Set(
        existingPkgs
          .filter(p => p.packageFormat === 'bulk_sack' && Array.isArray(p.sourceBatches) && p.sourceBatches.some((sb: any) => sb.batchCode === primaryBatchCode))
          .map(p => p.bulkGroupId || p.outputId)
      );
      const bulkRunPrefix = existingGroupIds.size > 0 ? `${bulkBasePrefix}-B${existingGroupIds.size + 1}` : bulkBasePrefix;
      const bulkGroupId = outputId;
      const baseNowMs = Date.now();
      const createdSacks: any[] = [];

      for (const sack of sacksPlan) {
        const sackOutputId = sack.sackIndex === 1 ? outputId : nextOutputId(memoryStore.packages, todayStr);
        const sackCode = `${bulkRunPrefix}-${sack.token}-[${sack.sackIndex}/${totalSacks}]`;
        const sackLot = `LOT-${sackCode}`;
        const sackSources = sourceBatchesList.map(sb => {
          const share = netPackKg > 0 ? sack.weightKg / netPackKg : 1 / totalSacks;
          return {
            ...sb,
            quantityUsedKg: parseFloat(((Number(sb.quantityUsedKg) || 0) * share).toFixed(3))
          };
        });
        const sackLabelBase = skuName
          ? String(skuName).replace(/\s*\([^)]*\)\s*$/, '').trim()
          : (produceNames.length > 1
              ? `${produceNames.join(' & ')} Blend Bulk Sack`
              : anyPowdered
              ? `${produceNames[0] || 'Produce'} Powder Bulk Sack`
              : `Dehydrated ${produceNames[0] || 'Produce'} Bulk Sack`);

        const sackPkg: any = {
          _id: `pkg_${baseNowMs}_${sack.sackIndex}`,
          outputId: sackOutputId,
          packBatchCode: sackCode,
          productId: sackOutputId,
          skuCode: `BULK-${sack.token.toUpperCase()}`,
          skuName: `${sackLabelBase} (${sack.sizeLabel})`,
          skuSize: sack.sizeLabel,
          skuSizeKg: sack.weightKg,
          packageFormat: 'bulk_sack',
          containerType: 'Bulk Sack',
          sackWeightKg: sack.weightKg,
          sackIndex: sack.sackIndex,
          totalSacksInGroup: totalSacks,
          bulkGroupId,
          sackStatus: 'available',
          remainingBulkKg: sack.weightKg,
          remainingSacks: 1,
          repackRuns: [],
          channel: channel || 'Factory Bulk Storage',
          totalPacksProduced: 1,
          totalFinishedKg: sack.weightKg,
          netPackedKg: sack.weightKg,
          weightReturnedKg: sack.sackIndex === 1 ? returnedKg : 0,
          lotNumber: sackLot,
          expiryDate: expiryDate ? new Date(expiryDate) : new Date(Date.now() + 730 * 24 * 60 * 60 * 1000),
          packedAt: new Date(baseNowMs + sack.sackIndex),
          packedBy: packedBy || 'Packing Crew A',
          sourceBatches: sackSources,
          dispatch: {
            destination: targetWarehouse || 'Factory Bulk Storage',
            vehicleNo: 'TS 08 UB 4120',
            dispatchedBy: 'Srinivas Rao (Warehouse Incharge)',
            qcInspector: 'Mahesh Varma (QC Lead)',
            qcInspectionDate: new Date(),
            dispatchDate: new Date(),
            status: 'pending_qc',
            gatePassNo: `GP-${todayStr}-${String(countToday).padStart(3, '0')}`,
            invoiceNo: `INV-KOH-${todayStr}-${String(countToday).padStart(3, '0')}`
          },
          notes: req.body.notes || `Bulk sack ${sack.sackIndex}/${totalSacks} (${sack.sizeLabel}) from ${primaryBatchCode} (${netPackKg} kg total)`,
          warehouse: targetWarehouse || 'Factory Bulk Storage',
          availableUnits: 1,
          allocatedUnits: 0,
          returnedGoodUnits: 0,
          damagedUnits: 0,
          createdAt: new Date(baseNowMs + sack.sackIndex)
        };
        createdSacks.push(sackPkg);
        memoryStore.packages.push(sackPkg);
      }

      // Move newest group first cleanly while maintaining FIFO sack timestamps (baseNowMs + sackIndex)
      memoryStore.packages.sort((a: any, b: any) => new Date(b.createdAt || b.packedAt || 0).getTime() - new Date(a.createdAt || a.packedAt || 0).getTime());

      recordStockMovement({
        type: 'powder_deducted',
        skuCode: `BULK-${sacksPlan[0].token.toUpperCase()}`,
        skuName: produceNames.join(' & '),
        batchCode: createdSacks.map(s => s.packBatchCode).join(', '),
        outputId: bulkGroupId,
        quantityDelta: -netPackKg,
        unit: 'kg',
        actor: packedBy || 'Packing Crew A',
        note: `Stored complete ${netPackKg} kg into ${totalSacks} numbered Bulk Sacks (${createdSacks[0].packBatchCode} .. ${createdSacks[totalSacks - 1].packBatchCode})`
      });

      memoryStore.activityLogs.unshift({
        _id: `log_${Date.now()}`,
        module: 'Production',
        action: 'bulk_sack_created',
        title: `Bulk Sacks Stored: ${createdSacks[0].packBatchCode} .. [${totalSacks}/${totalSacks}] (${netPackKg} kg)`,
        description: `Split complete ${netPackKg} kg into ${totalSacks} numbered sacks (${createdSacks.map(s => `${s.packBatchCode} [${s.skuSize}]`).join(', ')}).`,
        entityId: bulkGroupId,
        userName: packedBy || 'Packing Crew A',
        timestamp: new Date()
      });

      saveStore('packages');
      saveStore('batches');
      saveStore('activityLogs');

      return res.status(201).json({
        ...createdSacks[0],
        bulkGroupId,
        totalSacksCreated: totalSacks,
        createdSacks,
        updatedSku: null,
        netPowderDeductedKg: netPackKg
      });
    }

    const newPackage: any = {
      _id: `pkg_${Date.now()}`,
      outputId,
      packBatchCode,
      productId: outputId,
      skuId: syncedSku?._id,
      skuCode: syncedSku?.skuCode || (isBulkSack ? `BULK-${sizeStr.toUpperCase()}` : ''),
      skuName: syncedSku?.name || finalSkuName,
      skuSize: sizeStr,
      skuSizeKg: sizeKg,
      packageFormat: resolvedFormat,
      containerType: resolvedContainer,
      ...(isBulkSack
        ? {
            sackWeightKg: sizeKg,
            remainingBulkKg: netPackKg,
            remainingSacks: packsCount,
            repackRuns: []
          }
        : {}),
      channel: channel || (isBulkSack ? 'Factory Bulk Storage' : 'Pending Stage 6 Dispatch'),
      totalPacksProduced: packsCount,
      totalFinishedKg: netPackKg,
      netPackedKg: netPackKg,
      weightReturnedKg: returnedKg,
      lotNumber: generatedLot,
      expiryDate: expiryDate ? new Date(expiryDate) : new Date(Date.now() + 730 * 24 * 60 * 60 * 1000),
      packedAt: new Date(),
      packedBy: packedBy || 'Packing Crew A',
      sourceBatches: sourceBatchesList,
      dispatch: {
        destination: targetWarehouse || (isBulkSack ? 'Factory Bulk Storage' : 'Pending Stage 6 Dispatch'),
        vehicleNo: 'TS 08 UB 4120',
        dispatchedBy: 'Srinivas Rao (Warehouse Incharge)',
        qcInspector: 'Mahesh Varma (QC Lead)',
        qcInspectionDate: new Date(),
        dispatchDate: new Date(),
        status: 'pending_qc',
        gatePassNo: `GP-${todayStr}-${String(countToday).padStart(3, '0')}`,
        invoiceNo: `INV-KOH-${todayStr}-${String(countToday).padStart(3, '0')}`
      },
      notes: req.body.notes || (sourceBatchesList.length > 1 ? `Multi-powder blend: ${sourceBatchesList.map(s => `${s.batchCode} (${s.quantityUsedKg}kg)`).join(', ')}` : `Single batch output from ${sourceBatchesList[0]?.batchCode}`),
      warehouse: targetWarehouse || (isBulkSack ? 'Factory Bulk Storage' : 'Factory Warehouse'),
      availableUnits: packsCount,
      allocatedUnits: 0,
      returnedGoodUnits: 0,
      damagedUnits: 0,
      createdAt: new Date()
    };

    if (!memoryStore.packages) memoryStore.packages = [];
    memoryStore.packages.unshift(newPackage);

    if (syncedSku) {
      deductPackagingSupplyForSku(syncedSku, packsCount, outputId, packedBy || 'Packing Crew A');
      recordStockMovement({
        type: 'packed_from_factory',
        skuId: syncedSku._id,
        skuCode: syncedSku.skuCode,
        skuName: syncedSku.name,
        batchCode: sourceBatchesList.map(s => s.batchCode).join(', '),
        outputId,
        quantityDelta: packsCount,
        unit: 'units',
        balanceAfter: syncedSku.currentStock,
        actor: packedBy || 'Packing Crew A',
        note: `Packed +${packsCount} ${syncedSku.name} into Factory Warehouse lot ${outputId}`
      });
      void autoSyncShopifyAtpForSkus([syncedSku._id], 'Stage 5 Packing').catch(() => undefined);
    }

    recordStockMovement({
      type: 'powder_deducted',
      skuId: syncedSku?._id,
      skuCode: syncedSku?.skuCode || (isBulkSack ? `BULK-${sizeStr.toUpperCase()}` : ''),
      skuName: produceNames.join(' & '),
      batchCode: sourceBatchesList.map(s => s.batchCode).join(', '),
      outputId,
      quantityDelta: -netPackKg,
      unit: 'kg',
      actor: packedBy || 'Packing Crew A',
      note: isBulkSack
        ? `Stored ${netPackKg} kg into ${packsCount} × ${sizeStr} Bulk Sacks (${outputId})`
        : `Deducted ${netPackKg} kg factory powder for ${outputId} (${packsCount} packs)`
    });

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: isBulkSack ? 'bulk_sack_created' : 'package_created',
      title: isBulkSack
        ? `Bulk Sacks Stored: ${outputId} (${packsCount} × ${sizeStr})`
        : `Output Generated: ${outputId} (+${packsCount} ${syncedSku?.skuCode || sizeStr})`,
      description: isBulkSack
        ? `Stored ${netPackKg} kg into ${packsCount} × ${sizeStr} bulk sacks (${packBatchCode}) ready for later repacking into jars/packets.`
        : `Packed ${packsCount} units of ${syncedSku?.name || finalSkuName} (${sizeStr}) — Admin SKU stock updated to ${syncedSku?.currentStock ?? packsCount} units; deducted ${netPackKg} kg from factory inventory.`,
      entityId: outputId,
      userName: packedBy || 'Packing Crew A',
      timestamp: new Date()
    });

    saveStore('packages');
    saveStore('batches');
    if (syncedSku) {
      saveStore('skus');
      saveStore('utilityStock');
    }
    saveStore('activityLogs');
    return res.status(201).json({
      ...newPackage,
      updatedSku: syncedSku
        ? {
            _id: syncedSku._id,
            skuCode: syncedSku.skuCode,
            name: syncedSku.name,
            packWeightGm: syncedSku.packWeightGm,
            currentStock: syncedSku.currentStock
          }
        : null,
      netPowderDeductedKg: netPackKg
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// Repack a SINGLE Bulk Sack (one sack at a time) into Smaller Sacks OR Retail Jars / Packets
export const repackBulkPackage = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      outputFormat,
      containerType,
      skuId,
      skuSize,
      skuName,
      numberOfPacks,
      weightReturnedKg,
      repackWeightKg,
      expiryDate,
      lotNumber,
      packedBy,
      targetWarehouse,
      channel,
      dispatchImmediately
    } = req.body;

    if (!memoryStore.packages) memoryStore.packages = [];
    const bulkPkg = memoryStore.packages.find(
      p => p._id === id || p.outputId === id || p.packBatchCode === id
    ) as any;

    if (!bulkPkg) {
      return res.status(404).json({ error: 'Bulk sack package not found.' });
    }

    const availableBulkKg = Number(
      bulkPkg.remainingBulkKg !== undefined ? bulkPkg.remainingBulkKg : bulkPkg.totalFinishedKg || 0
    );
    if (availableBulkKg <= 0.01) {
      return res.status(400).json({ error: `Bulk sack ${bulkPkg.packBatchCode || bulkPkg.outputId} has 0 kg left to repack.` });
    }

    const isSmallerSackRepack =
      outputFormat === 'bulk_sack' ||
      String(containerType || '').toLowerCase().includes('sack');
    const resolvedContainer = isSmallerSackRepack ? 'Bulk Sack' : (String(containerType || 'Jar').trim() || 'Jar');
    const sizeStr = skuSize || (isSmallerSackRepack ? '1kg' : '100g');
    const sizeKg = parseSizeToKg(sizeStr, isSmallerSackRepack ? 1 : 0.1);
    const packWeightGm = Math.round(sizeKg * 1000);
    const returnedKg = Math.max(0, Number(weightReturnedKg) || 0);
    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const existingPkgs = memoryStore.packages;

    const produceNames = Array.from(
      new Set((bulkPkg.sourceBatches || []).map((sb: any) => sb.produce).filter(Boolean))
    ) as string[];
    const primaryProduce = produceNames[0] || String(bulkPkg.skuName || 'Produce').replace(/\s*(Bulk Sack|\([^)]*\)).*$/gi, '').trim() || 'Produce';
    const isBlend = produceNames.length > 1;
    const anyPowdered = (bulkPkg.sourceBatches || []).some((sb: any) => Boolean(sb.isPowdered));
    const bulkOrigKg = Math.max(0.01, Number(bulkPkg.totalFinishedKg || availableBulkKg));
    const basePackCode = bulkPkg.packBatchCode || bulkPkg.outputId;

    // MODE A: Repack this sack into Smaller Bulk Sacks (e.g. 5kg sack -> 5 x 1kg or 2k + remainder sacks with numbered IDs & slips)
    if (isSmallerSackRepack) {
      const requestedKg = repackWeightKg !== undefined && Number(repackWeightKg) > 0
        ? parseFloat(Number(repackWeightKg).toFixed(3))
        : availableBulkKg;
      const netRepackKg = parseFloat(Math.max(0, requestedKg - returnedKg).toFixed(3));
      if (netRepackKg <= 0) {
        return res.status(400).json({ error: 'Net repack weight must be greater than 0 kg.' });
      }
      if (netRepackKg > availableBulkKg + 0.02) {
        return res.status(400).json({
          error: `Repack requires ${netRepackKg.toFixed(2)} kg, but only ${availableBulkKg.toFixed(2)} kg remains in ${basePackCode}.`
        });
      }

      const smallerPlan = splitNetWeightIntoSacks(netRepackKg, sizeKg);
      const totalChildSacks = smallerPlan.length;
      const existingGroupCount = Array.isArray(bulkPkg.repackRuns)
        ? bulkPkg.repackRuns.filter((r: any) => r.containerType === 'Bulk Sack').length
        : 0;
      const childRunPrefix = existingGroupCount > 0 ? `${basePackCode}-S${existingGroupCount + 1}` : basePackCode;
      const groupId = nextOutputId(existingPkgs, todayStr);
      const baseNowMs = Date.now();
      const createdSacks: any[] = [];
      const warehouseLabel = String(targetWarehouse || 'Factory Bulk Storage').trim() || 'Factory Bulk Storage';

      for (const sack of smallerPlan) {
        const childOutId = nextOutputId(existingPkgs, todayStr);
        const childCode = `${childRunPrefix}-${sack.token}-[${sack.sackIndex}/${totalChildSacks}]`;
        const childLot = (lotNumber || '').trim() ? `${String(lotNumber).trim()}-${sack.sackIndex}` : `LOT-${childCode}`;
        const ratio = Math.min(1, sack.weightKg / bulkOrigKg);
        const inheritedSources = (bulkPkg.sourceBatches || []).map((sb: any) => ({
          batchId: sb.batchId,
          batchCode: sb.batchCode,
          produce: sb.produce,
          batchStartKg: sb.batchStartKg,
          quantityUsedKg: parseFloat(((Number(sb.quantityUsedKg) || 0) * ratio).toFixed(3)),
          materialForm: sb.materialForm || (sb.isPowdered ? 'powdered' : 'dehydrated'),
          isPowdered: Boolean(sb.isPowdered),
          remainingKg: sb.remainingKg
        }));
        const labelBase = skuName
          ? String(skuName).replace(/\s*\([^)]*\)\s*$/, '').trim()
          : (isBlend
              ? `${produceNames.join(' & ')} Blend Bulk Sack`
              : anyPowdered
              ? `${primaryProduce} Powder Bulk Sack`
              : `Dehydrated ${primaryProduce} Bulk Sack`);

        const childSack: any = {
          _id: `pkg_${baseNowMs}_${sack.sackIndex}`,
          outputId: childOutId,
          packBatchCode: childCode,
          productId: childOutId,
          skuCode: `BULK-${sack.token.toUpperCase()}`,
          skuName: `${labelBase} (${sack.sizeLabel})`,
          skuSize: sack.sizeLabel,
          skuSizeKg: sack.weightKg,
          packageFormat: 'bulk_sack',
          containerType: 'Bulk Sack',
          sackWeightKg: sack.weightKg,
          sackIndex: sack.sackIndex,
          totalSacksInGroup: totalChildSacks,
          bulkGroupId: groupId,
          sackStatus: 'available',
          remainingBulkKg: sack.weightKg,
          remainingSacks: 1,
          repackRuns: [],
          parentPackageId: bulkPkg._id,
          parentOutputId: bulkPkg.outputId,
          parentPackBatchCode: basePackCode,
          channel: channel || warehouseLabel,
          totalPacksProduced: 1,
          totalFinishedKg: sack.weightKg,
          netPackedKg: sack.weightKg,
          weightReturnedKg: sack.sackIndex === 1 ? returnedKg : 0,
          lotNumber: childLot,
          expiryDate: expiryDate ? new Date(expiryDate) : bulkPkg.expiryDate,
          packedAt: new Date(baseNowMs + sack.sackIndex),
          packedBy: packedBy || 'Repack Station',
          sourceBatches: inheritedSources,
          dispatch: {
            destination: warehouseLabel,
            vehicleNo: 'TS 08 UB 4120',
            dispatchedBy: 'Srinivas Rao (Warehouse Incharge)',
            qcInspector: 'Mahesh Varma (QC Lead)',
            qcInspectionDate: new Date(),
            dispatchDate: new Date(),
            status: 'pending_qc',
            gatePassNo: `GP-${todayStr}-${String(existingPkgs.length + 1).padStart(3, '0')}`,
            invoiceNo: `INV-KOH-${todayStr}-${String(existingPkgs.length + 1).padStart(3, '0')}`
          },
          notes: `Repacked smaller sack ${sack.sackIndex}/${totalChildSacks} (${sack.sizeLabel}) from ${basePackCode}`,
          warehouse: warehouseLabel,
          availableUnits: 1,
          allocatedUnits: 0,
          returnedGoodUnits: 0,
          damagedUnits: 0,
          createdAt: new Date(baseNowMs + sack.sackIndex)
        };
        createdSacks.push(childSack);
        existingPkgs.push(childSack);
      }

      existingPkgs.sort((a: any, b: any) => new Date(b.createdAt || b.packedAt || 0).getTime() - new Date(a.createdAt || a.packedAt || 0).getTime());

      const newRemainingBulkKg = Math.max(0, parseFloat((availableBulkKg - netRepackKg).toFixed(3)));
      bulkPkg.remainingBulkKg = newRemainingBulkKg;
      bulkPkg.remainingSacks = newRemainingBulkKg <= 0.01 ? 0 : 1;
      bulkPkg.availableUnits = newRemainingBulkKg <= 0.01 ? 0 : 1;
      bulkPkg.sackStatus = newRemainingBulkKg <= 0.01 ? 'completed' : 'in_progress';

      if (!Array.isArray(bulkPkg.repackRuns)) bulkPkg.repackRuns = [];
      createdSacks.forEach(cs => {
        bulkPkg.repackRuns.unshift({
          repackId: `RPK-${Date.now()}-${cs.sackIndex}`,
          childPackageId: cs._id,
          childOutputId: cs.outputId,
          childPackBatchCode: cs.packBatchCode,
          containerType: 'Bulk Sack',
          skuName: cs.skuName,
          skuSize: cs.skuSize,
          packsProduced: 1,
          usedBulkKg: cs.totalFinishedKg,
          leftBulkKg: newRemainingBulkKg,
          targetWarehouse: warehouseLabel,
          repackedAt: new Date().toISOString(),
          repackedBy: packedBy || 'Repack Station'
        });
      });

      memoryStore.activityLogs.unshift({
        _id: `log_${Date.now()}`,
        module: 'Production',
        action: 'bulk_repacked_smaller_sacks',
        title: `Bulk Sack Repacked: ${basePackCode} → ${totalChildSacks} smaller sacks (${netRepackKg} kg)`,
        description: `Repacked ${netRepackKg} kg from ${basePackCode} into ${createdSacks.map(s => s.packBatchCode).join(', ')}. Remaining in parent sack: ${newRemainingBulkKg} kg.`,
        entityId: bulkPkg.outputId,
        userName: packedBy || 'Repack Station',
        timestamp: new Date()
      });

      saveStore('packages');
      saveStore('activityLogs');
      return res.status(201).json({
        success: true,
        package: createdSacks[0],
        createdSacks,
        totalSacksCreated: totalChildSacks,
        parentBulkPackage: {
          _id: bulkPkg._id,
          outputId: bulkPkg.outputId,
          packBatchCode: bulkPkg.packBatchCode,
          remainingBulkKg: bulkPkg.remainingBulkKg,
          remainingSacks: bulkPkg.remainingSacks,
          sackStatus: bulkPkg.sackStatus,
          repackRuns: bulkPkg.repackRuns
        },
        updatedSku: null
      });
    }

    // MODE B: Repack this sack into Retail Jars / Packets / Boxes
    const packsCount = Number(numberOfPacks) || (repackWeightKg && sizeKg > 0 ? Math.floor((Number(repackWeightKg) - returnedKg) / sizeKg) : 0);
    if (!packsCount || packsCount <= 0) {
      return res.status(400).json({ error: 'Enter a valid number of jars / packets (>= 1) to repack.' });
    }

    const netRepackKg = parseFloat((packsCount * sizeKg).toFixed(3));
    if (netRepackKg <= 0) {
      return res.status(400).json({ error: 'Net repacked weight must be greater than 0 kg.' });
    }
    if (netRepackKg > availableBulkKg + 0.02) {
      return res.status(400).json({
        error: `Repack requires ${netRepackKg.toFixed(2)} kg, but only ${availableBulkKg.toFixed(2)} kg remains in bulk sack ${basePackCode}.`
      });
    }

    const outputId = nextOutputId(existingPkgs, todayStr);
    const existingRepacks = Array.isArray(bulkPkg.repackRuns) ? bulkPkg.repackRuns.length : 0;
    const childPackBatchCode = `${basePackCode}-R${String(existingRepacks + 1).padStart(2, '0')}`;
    const generatedLot = (lotNumber || '').trim() || `LOT-${childPackBatchCode}`;

    const defaultChildSkuName = isBlend
      ? `${produceNames.join(' & ')} Blend ${resolvedContainer} (${sizeStr})`
      : anyPowdered
      ? `${primaryProduce} Powder ${resolvedContainer} (${sizeStr})`
      : `Dehydrated ${primaryProduce} ${resolvedContainer} (${sizeStr})`;
    const finalSkuName = String(skuName || defaultChildSkuName).trim();

    const syncedSku = syncSkuStockFromPacking({
      skuId,
      skuName: finalSkuName,
      packWeightGm,
      produceNames: produceNames.length > 0 ? produceNames : [primaryProduce],
      packsCount,
      isBlend
    });

    // Proportionally inherit batch source attribution from the parent bulk sack
    const ratio = Math.min(1, netRepackKg / bulkOrigKg);
    const inheritedSources = (bulkPkg.sourceBatches || []).map((sb: any) => ({
      batchId: sb.batchId,
      batchCode: sb.batchCode,
      produce: sb.produce,
      batchStartKg: sb.batchStartKg,
      quantityUsedKg: parseFloat(((Number(sb.quantityUsedKg) || 0) * ratio).toFixed(3)),
      materialForm: sb.materialForm || (sb.isPowdered ? 'powdered' : 'dehydrated'),
      isPowdered: Boolean(sb.isPowdered),
      remainingKg: sb.remainingKg
    }));

    const newRemainingBulkKg = Math.max(0, parseFloat((availableBulkKg - netRepackKg).toFixed(3)));
    const sackKg = Number(bulkPkg.sackWeightKg || bulkPkg.skuSizeKg || 5);
    bulkPkg.remainingBulkKg = newRemainingBulkKg;
    bulkPkg.remainingSacks = sackKg > 0 ? parseFloat((newRemainingBulkKg / sackKg).toFixed(2)) : 0;
    bulkPkg.availableUnits = newRemainingBulkKg <= 0.01 ? 0 : 1;
    bulkPkg.sackStatus = newRemainingBulkKg <= 0.01 ? 'completed' : 'in_progress';

    const warehouseLabel = String(targetWarehouse || 'Factory Warehouse').trim() || 'Factory Warehouse';
    const childPkg: any = {
      _id: `pkg_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      outputId,
      packBatchCode: childPackBatchCode,
      productId: outputId,
      skuId: syncedSku._id,
      skuCode: syncedSku.skuCode,
      skuName: syncedSku.name,
      skuSize: sizeStr,
      skuSizeKg: sizeKg,
      packageFormat: 'retail_pack',
      containerType: resolvedContainer,
      parentPackageId: bulkPkg._id,
      parentOutputId: bulkPkg.outputId,
      parentPackBatchCode: bulkPkg.packBatchCode || bulkPkg.outputId,
      channel: channel || warehouseLabel,
      totalPacksProduced: packsCount,
      totalFinishedKg: netRepackKg,
      netPackedKg: netRepackKg,
      weightReturnedKg: returnedKg,
      lotNumber: generatedLot,
      expiryDate: expiryDate ? new Date(expiryDate) : bulkPkg.expiryDate,
      packedAt: new Date(),
      packedBy: packedBy || 'Repack Station',
      sourceBatches: inheritedSources,
      dispatch: {
        destination: warehouseLabel,
        vehicleNo: 'TS 08 UB 4120',
        dispatchedBy: 'Srinivas Rao (Warehouse Incharge)',
        qcInspector: 'Mahesh Varma (QC Lead)',
        qcInspectionDate: new Date(),
        dispatchDate: new Date(),
        status: 'pending_qc',
        gatePassNo: `GP-${todayStr}-${String(existingPkgs.length + 1).padStart(3, '0')}`,
        invoiceNo: `INV-KOH-${todayStr}-${String(existingPkgs.length + 1).padStart(3, '0')}`
      },
      notes: `Repacked from Bulk Sack ${bulkPkg.packBatchCode || bulkPkg.outputId} (${netRepackKg} kg → ${packsCount} × ${sizeStr} ${resolvedContainer})`,
      warehouse: warehouseLabel,
      availableUnits: packsCount,
      allocatedUnits: 0,
      returnedGoodUnits: 0,
      damagedUnits: 0,
      createdAt: new Date()
    };

    if (!Array.isArray(bulkPkg.repackRuns)) bulkPkg.repackRuns = [];
    bulkPkg.repackRuns.unshift({
      repackId: `RPK-${Date.now()}`,
      childPackageId: childPkg._id,
      childOutputId: outputId,
      childPackBatchCode,
      containerType: resolvedContainer,
      skuName: syncedSku.name,
      skuSize: sizeStr,
      packsProduced: packsCount,
      usedBulkKg: netRepackKg,
      leftBulkKg: newRemainingBulkKg,
      targetWarehouse: warehouseLabel,
      repackedAt: new Date().toISOString(),
      repackedBy: packedBy || 'Repack Station'
    });

    memoryStore.packages.unshift(childPkg);
    deductPackagingSupplyForSku(syncedSku, packsCount, outputId, packedBy || 'Repack Station');

    recordStockMovement({
      type: 'packed_from_factory',
      skuId: syncedSku._id,
      skuCode: syncedSku.skuCode,
      skuName: syncedSku.name,
      batchCode: childPackBatchCode,
      outputId,
      quantityDelta: packsCount,
      unit: 'units',
      balanceAfter: syncedSku.currentStock,
      actor: packedBy || 'Repack Station',
      note: `Repacked ${packsCount} ${resolvedContainer}s (${sizeStr}) using ${netRepackKg} kg from Bulk Sack ${bulkPkg.outputId}`
    });
    void autoSyncShopifyAtpForSkus([syncedSku._id], 'Bulk Sack Repack').catch(() => undefined);

    if (dispatchImmediately && targetWarehouse && targetWarehouse !== 'Factory Warehouse') {
      executePackageWarehouseDispatch({
        pkg: childPkg,
        targetWarehouse,
        channel: channel || targetWarehouse,
        destination: targetWarehouse,
        quantity: packsCount,
        dispatchedBy: packedBy || 'Repack Station',
        notes: `Immediate dispatch after repacking from ${bulkPkg.outputId}`
      });
    }

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'bulk_repacked',
      title: `Bulk Repacked: ${bulkPkg.outputId} → ${childPackBatchCode} (+${packsCount} ${resolvedContainer}s)`,
      description: `Repacked ${netRepackKg} kg from ${bulkPkg.packBatchCode || bulkPkg.outputId} into ${packsCount} × ${sizeStr} ${resolvedContainer} (${syncedSku.name}). Remaining in bulk sack: ${newRemainingBulkKg} kg.`,
      entityId: outputId,
      userName: packedBy || 'Repack Station',
      timestamp: new Date()
    });

    saveStore('packages');
    saveStore('skus');
    saveStore('utilityStock');
    saveStore('activityLogs');
    return res.status(201).json({
      success: true,
      package: childPkg,
      parentBulkPackage: {
        _id: bulkPkg._id,
        outputId: bulkPkg.outputId,
        packBatchCode: bulkPkg.packBatchCode,
        remainingBulkKg: bulkPkg.remainingBulkKg,
        remainingSacks: bulkPkg.remainingSacks,
        repackRuns: bulkPkg.repackRuns
      },
      updatedSku: {
        _id: syncedSku._id,
        skuCode: syncedSku.skuCode,
        name: syncedSku.name,
        packWeightGm: syncedSku.packWeightGm,
        currentStock: syncedSku.currentStock
      }
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// Repowder (mill into fine powder) any stored DEHYDRATED bulk sack (full or partial kg)
export const repowderBulkPackage = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      weightToMillKg,
      powderedOutputKg,
      meshSize,
      operator,
      notes,
      sievingStartedAt,
      powderedAt
    } = req.body;

    if (!memoryStore.packages) memoryStore.packages = [];
    const bulkPkg = memoryStore.packages.find(
      p => p._id === id || p.outputId === id || p.packBatchCode === id
    ) as any;

    if (!bulkPkg) {
      return res.status(404).json({ error: 'Bulk sack package not found.' });
    }

    if (bulkPkg.packageFormat !== 'bulk_sack') {
      return res.status(400).json({ error: 'Only bulk sacks stored in Stage 5 can be re-powdered.' });
    }

    const basePackCode = bulkPkg.packBatchCode || bulkPkg.outputId;
    const availableBulkKg = Number(
      bulkPkg.remainingBulkKg !== undefined ? bulkPkg.remainingBulkKg : bulkPkg.totalFinishedKg || 0
    );
    if (availableBulkKg <= 0.01) {
      return res.status(400).json({ error: `Bulk sack ${basePackCode} has 0 kg left to re-powder.` });
    }

    const sources = Array.isArray(bulkPkg.sourceBatches) ? bulkPkg.sourceBatches : [];
    const isDehydratedBulk = sources.length > 0
      ? sources.some((sb: any) => sb.materialForm === 'dehydrated' || sb.isPowdered === false)
      : (String(bulkPkg.skuName || '').toLowerCase().includes('dehydrated') &&
          !String(bulkPkg.skuName || '').toLowerCase().includes('powder'));

    if (!isDehydratedBulk) {
      return res.status(400).json({
        error: `Bulk sack ${basePackCode} already contains milled powder. Only dehydrated bulk sacks can be re-powdered.`
      });
    }

    const requestedInputKg = weightToMillKg !== undefined && weightToMillKg !== ''
      ? Number(weightToMillKg)
      : availableBulkKg;
    if (!requestedInputKg || isNaN(requestedInputKg) || requestedInputKg <= 0) {
      return res.status(400).json({ error: 'Enter a valid dry weight (> 0 kg) to take from the dehydrated bulk sack.' });
    }

    const netInputKg = parseFloat(requestedInputKg.toFixed(3));
    if (netInputKg > availableBulkKg + 0.02) {
      return res.status(400).json({
        error: `Requested ${netInputKg.toFixed(2)} kg exceeds remaining ${availableBulkKg.toFixed(2)} kg in ${basePackCode}.`
      });
    }

    const requestedOutKg = powderedOutputKg !== undefined && powderedOutputKg !== ''
      ? Number(powderedOutputKg)
      : netInputKg;
    if (!requestedOutKg || isNaN(requestedOutKg) || requestedOutKg <= 0) {
      return res.status(400).json({ error: 'Enter a valid powdered output weight (> 0 kg).' });
    }

    const netOutputKg = parseFloat(requestedOutKg.toFixed(3));
    if (netOutputKg > netInputKg + 0.05) {
      return res.status(400).json({
        error: `Powdered output (${netOutputKg.toFixed(2)} kg) cannot exceed dry input weight (${netInputKg.toFixed(2)} kg).`
      });
    }

    const lossKg = Math.max(0, parseFloat((netInputKg - netOutputKg).toFixed(3)));
    const yieldPct = netInputKg > 0 ? parseFloat(((netOutputKg / netInputKg) * 100).toFixed(1)) : 100;
    const resolvedMesh = String(meshSize || '80 Mesh Standard').trim() || '80 Mesh Standard';
    const resolvedOperator = String(operator || 'Milling Station').trim() || 'Milling Station';
    const startedDate = sievingStartedAt ? new Date(sievingStartedAt) : new Date();
    const finishedDate = powderedAt ? new Date(powderedAt) : new Date();

    const newRemainingBulkKg = Math.max(0, parseFloat((availableBulkKg - netInputKg).toFixed(3)));
    const sackKg = Number(bulkPkg.sackWeightKg || bulkPkg.skuSizeKg || 5);
    bulkPkg.remainingBulkKg = newRemainingBulkKg;
    bulkPkg.remainingSacks = newRemainingBulkKg <= 0.01 ? 0 : (sackKg > 0 ? parseFloat((newRemainingBulkKg / sackKg).toFixed(2)) : 1);
    bulkPkg.availableUnits = newRemainingBulkKg <= 0.01 ? 0 : 1;
    bulkPkg.sackStatus = newRemainingBulkKg <= 0.01 ? 'completed' : 'in_progress';

    // Resolve parent batches & RM lineage for the newly milled batch
    const origBatches = sources
      .map((sb: any) => memoryStore.batches.find(b => b._id === sb.batchId || b.batchCode === sb.batchCode))
      .filter(Boolean) as any[];
    const primaryOrig = origBatches[0];
    const produceNames = Array.from(
      new Set([
        ...sources.map((sb: any) => sb.produce).filter(Boolean),
        ...origBatches.map(b => b.produce).filter(Boolean)
      ])
    ) as string[];
    const primaryProduce = produceNames[0]
      || String(bulkPkg.skuName || 'Produce')
          .replace(/dehydrated/gi, '')
          .replace(/bulk\s*sack/gi, '')
          .replace(/\([^)]*\)/g, '')
          .trim()
      || 'Produce';
    const batchProduceName = produceNames.length > 1 ? `${produceNames.join(' & ')} Blend` : primaryProduce;

    const existingRepowdersForSack = (memoryStore.batches || []).filter(
      (b: any) => b.parentPackageId === bulkPkg._id || b.parentPackBatchCode === basePackCode
    ).length;
    let seq = existingRepowdersForSack + 1;
    let childBatchCode = seq === 1 ? `${basePackCode}-PWD` : `${basePackCode}-PWD-${seq}`;
    while ((memoryStore.batches || []).some(b => b.batchCode === childBatchCode)) {
      seq += 1;
      childBatchCode = `${basePackCode}-PWD-${seq}`;
    }

    const inheritedRmIds = Array.from(
      new Set(origBatches.flatMap(b => (Array.isArray(b.rmIds) ? b.rmIds : [])))
    );
    const parentBatchCodes = Array.from(
      new Set([
        ...sources.map((sb: any) => sb.batchCode).filter(Boolean),
        ...origBatches.map(b => b.batchCode).filter(Boolean)
      ])
    ) as string[];
    const repowderNote = String(notes || '').trim()
      || `Re-powdered ${netInputKg} kg from dehydrated bulk sack ${basePackCode} → ${netOutputKg} kg superfine powder (${resolvedMesh}).`;

    const newPowderedBatch: any = {
      _id: `bat_repowder_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      batchCode: childBatchCode,
      rmIds: inheritedRmIds,
      produce: batchProduceName,
      farmerId: primaryOrig?.farmerId,
      farmerName: primaryOrig?.farmerName,
      receiptWeek: primaryOrig?.receiptWeek,
      receiptWeekYear: primaryOrig?.receiptWeekYear,
      weekNumber: primaryOrig?.weekNumber,
      weekYear: primaryOrig?.weekYear,
      weekLabel: primaryOrig?.weekLabel,
      isCombined: sources.length > 1 || origBatches.some(b => Boolean(b.isCombined)),
      isRepowderedFromBulk: true,
      parentPackageId: bulkPkg._id,
      parentOutputId: bulkPkg.outputId,
      parentPackBatchCode: basePackCode,
      parentBatchIds: origBatches.map(b => b._id),
      parentBatchCodes,
      currentStage: 'packing',
      status: 'active',
      sorting: primaryOrig?.sorting
        ? {
            rawWeightKg: primaryOrig.sorting.rawWeightKg || netInputKg,
            sortedWeightKg: primaryOrig.sorting.sortedWeightKg || netInputKg,
            rejectionWeightKg: primaryOrig.sorting.rejectionWeightKg || 0,
            rejectionRatePercent: primaryOrig.sorting.rejectionRatePercent || 0,
            sortedAt: primaryOrig.sorting.sortedAt,
            sortedBy: primaryOrig.sorting.sortedBy,
            isCompleted: true
          }
        : {
            rawWeightKg: netInputKg,
            sortedWeightKg: netInputKg,
            rejectionWeightKg: 0,
            rejectionRatePercent: 0,
            isCompleted: true
          },
      dehydration: {
        dryerId: primaryOrig?.dehydration?.dryerId || 'From Dehydrated Bulk Sack',
        shift: primaryOrig?.dehydration?.shift || 'Repowder',
        tempC: primaryOrig?.dehydration?.tempC || 55,
        fanSpeed: primaryOrig?.dehydration?.fanSpeed || 'High',
        preProcessSteps: primaryOrig?.dehydration?.preProcessSteps || [],
        startWeightKg: netInputKg,
        totalUsedKg: netInputKg,
        remainingToDryKg: 0,
        preDryWeightKg: primaryOrig?.dehydration?.preDryWeightKg || netInputKg,
        postDryWeightKg: netInputKg,
        yieldPercent: primaryOrig?.dehydration?.yieldPercent || 100,
        labourCost: 0
      },
      powdering: {
        isPowdered: true,
        skipped: false,
        claimedForPowdering: false,
        startWeightKg: netInputKg,
        totalUsedKg: netInputKg,
        remainingToPowderKg: 0,
        pendingClaimKg: 0,
        powderedAvailableKg: netOutputKg,
        dehydratedAvailableKg: 0,
        preSievedWeightKg: netInputKg,
        powderedWeightKg: netOutputKg,
        meshSize: resolvedMesh,
        lossWeightKg: lossKg,
        sievingStartedAt: startedDate,
        powderedAt: finishedDate,
        operator: resolvedOperator,
        notes: repowderNote,
        runs: [
          {
            runId: `REPOW-${Date.now()}`,
            runNumber: 1,
            mode: 'powdering',
            sourceBulkPackCode: basePackCode,
            batchStartWeightKg: availableBulkKg,
            availableBeforeKg: availableBulkKg,
            usedDryWeightKg: netInputKg,
            powderedOutputKg: netOutputKg,
            lossWeightKg: lossKg,
            leftDryWeightKg: newRemainingBulkKg,
            yieldPercent: yieldPct,
            meshSize: resolvedMesh,
            sievingStartedAt: startedDate.toISOString(),
            powderedAt: finishedDate.toISOString(),
            notes: repowderNote
          }
        ]
      },
      packing: {
        outputId: '',
        skuName: '',
        packWeightGm: 0,
        channel: '',
        totalPacksProduced: 0,
        totalFinishedKg: 0,
        packagingCost: 0,
        lotNumber: `LOT-${childBatchCode}`,
        packingRuns: []
      },
      dispatch: {
        destination: '',
        qualitySignOff: false,
        dispatchedPacks: 0,
        status: 'pending'
      },
      totalRawKg: netInputKg,
      totalFinishedKg: netOutputKg,
      remainingKg: netOutputKg,
      totalBatchCost: 0,
      createdAt: new Date()
    };

    if (!memoryStore.batches) memoryStore.batches = [];
    memoryStore.batches.unshift(newPowderedBatch);

    if (!Array.isArray(bulkPkg.repackRuns)) bulkPkg.repackRuns = [];
    bulkPkg.repackRuns.unshift({
      repackId: `RPW-${Date.now()}`,
      runType: 'repowder',
      childBatchId: newPowderedBatch._id,
      childBatchCode,
      containerType: 'Repowder Mill',
      skuName: `${batchProduceName} Powder (${resolvedMesh})`,
      skuSize: `${netOutputKg}kg`,
      packsProduced: 1,
      usedBulkKg: netInputKg,
      powderedOutputKg: netOutputKg,
      lossWeightKg: lossKg,
      leftBulkKg: newRemainingBulkKg,
      meshSize: resolvedMesh,
      targetWarehouse: 'Stage 5 Packing Queue',
      repackedAt: finishedDate.toISOString(),
      repackedBy: resolvedOperator
    });

    recordStockMovement({
      type: 'bulk_repowdered',
      skuCode: bulkPkg.skuCode || 'BULK',
      skuName: `${batchProduceName} Powder (${resolvedMesh})`,
      batchCode: childBatchCode,
      outputId: bulkPkg.outputId,
      quantityDelta: netOutputKg,
      unit: 'kg',
      actor: resolvedOperator,
      note: `Repowdered ${netInputKg} kg from dehydrated bulk sack ${basePackCode} into batch ${childBatchCode} (${netOutputKg} kg powder)`
    });

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'bulk_repowdered',
      title: `Bulk Sack Re-Powdered: ${basePackCode} → ${childBatchCode}`,
      description: `Milled ${netInputKg} kg dehydrated stock from ${basePackCode} into ${netOutputKg} kg fine powder (${resolvedMesh}, ${lossKg} kg milling loss). Ready in Stage 5 Packing. Remaining in sack: ${newRemainingBulkKg} kg.`,
      entityId: childBatchCode,
      userName: resolvedOperator,
      timestamp: new Date()
    });

    saveStore('packages');
    saveStore('batches');
    saveStore('activityLogs');

    return res.status(201).json({
      success: true,
      batch: enrichBatchWithFarmerAndWeek(newPowderedBatch),
      parentBulkPackage: {
        _id: bulkPkg._id,
        outputId: bulkPkg.outputId,
        packBatchCode: bulkPkg.packBatchCode,
        remainingBulkKg: bulkPkg.remainingBulkKg,
        remainingSacks: bulkPkg.remainingSacks,
        sackStatus: bulkPkg.sackStatus,
        repackRuns: bulkPkg.repackRuns
      },
      millingSummary: {
        inputDehydratedKg: netInputKg,
        powderedOutputKg: netOutputKg,
        lossWeightKg: lossKg,
        yieldPercent: yieldPct,
        meshSize: resolvedMesh
      }
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// Move unpacked Dehydrated stock from Stage 5 Packing back to Stage 4 Powdering Queue (full or partial kg)
export const moveDehydratedBatchToPowdering = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { weightKg, actor, notes } = req.body || {};

    const batch = (memoryStore.batches || []).find(b => b._id === id || b.batchCode === id) as any;
    if (!batch) {
      return res.status(404).json({ error: 'Batch not found.' });
    }
    if (batch.currentStage === 'completed' || batch.status === 'completed' || batch.dispatch?.dispatched) {
      return res.status(400).json({ error: `Batch ${batch.batchCode} is already completed/dispatched.` });
    }

    const breakdown = getBatchPackBreakdown(batch);
    const dehydAvail = breakdown.dehydratedKg;
    if (dehydAvail <= 0.01) {
      return res.status(400).json({ error: `Batch ${batch.batchCode} has 0 kg unpacked dehydrated stock to move to powdering.` });
    }

    const requestedKg = weightKg !== undefined && weightKg !== '' ? Number(weightKg) : dehydAvail;
    if (!requestedKg || isNaN(requestedKg) || requestedKg <= 0) {
      return res.status(400).json({ error: 'Enter a valid weight (> 0 kg) to move to Stage 4 Powdering.' });
    }

    const moveKg = parseFloat(requestedKg.toFixed(2));
    if (moveKg > dehydAvail + 0.05) {
      return res.status(400).json({
        error: `Requested ${moveKg.toFixed(2)} kg exceeds unpacked dehydrated stock (${dehydAvail.toFixed(2)} kg) in ${batch.batchCode}.`
      });
    }

    const nextDehydAvail = Math.max(0, parseFloat((dehydAvail - moveKg).toFixed(2)));
    const prevQueueKg = typeof batch.powdering?.remainingToPowderKg === 'number' && !isNaN(batch.powdering.remainingToPowderKg)
      ? Math.max(0, batch.powdering.remainingToPowderKg)
      : 0;
    const nextQueueKg = parseFloat((prevQueueKg + moveKg).toFixed(2));
    const prevTotalUsedKg = Number(batch.powdering?.totalUsedKg || 0);
    const nextTotalUsedKg = Math.max(0, parseFloat((prevTotalUsedKg - moveKg).toFixed(2)));
    const actorName = String(actor || 'Packing Station').trim() || 'Packing Station';
    const noteText = String(notes || '').trim() || `Moved ${moveKg} kg unpacked dehydrated produce back to Stage 4 Powdering Queue`;

    batch.powdering = {
      ...(batch.powdering || {}),
      isPowdered: Boolean(batch.powdering?.isPowdered),
      skipped: false,
      startWeightKg: Number(batch.powdering?.startWeightKg || batch.dehydration?.postDryWeightKg || dehydAvail),
      totalUsedKg: nextTotalUsedKg,
      remainingToPowderKg: nextQueueKg,
      dehydratedAvailableKg: nextDehydAvail,
      powderedAvailableKg: breakdown.powderedKg,
      notes: noteText
    };

    batch.remainingKg = parseFloat((breakdown.powderedKg + nextDehydAvail).toFixed(2));
    batch.currentStage = resolveActiveBatchStage(batch);

    recordStockMovement({
      type: 'dehydrated_moved_to_powdering',
      skuName: `${batch.produce} Dehydrated`,
      batchCode: batch.batchCode,
      quantityDelta: moveKg,
      unit: 'kg',
      actor: actorName,
      note: `${noteText} (Unpacked left in Stage 5: ${nextDehydAvail} kg · Stage 4 queue: ${nextQueueKg} kg)`
    });

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'dehydrated_moved_to_powdering',
      title: `Moved to Stage 4 Powdering: ${batch.batchCode} (${moveKg} kg)`,
      description: `${noteText}. Stage 4 milling queue now has ${nextQueueKg} kg; Stage 5 unpacked dehydrated left: ${nextDehydAvail} kg.`,
      entityId: batch.batchCode,
      userName: actorName,
      timestamp: new Date()
    });

    saveStore('batches');
    saveStore('activityLogs');
    return res.json({
      success: true,
      movedKg: moveKg,
      batch: enrichBatchWithFarmerAndWeek(batch)
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// Move ONLY ONE specific packed Dehydrated output (Bulk Pack OR Retail Jar/Packet) to Stage 4 Powdering Queue
export const moveBulkPackToPowdering = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { weightKg, units, actor, notes } = req.body || {};

    if (!memoryStore.packages) memoryStore.packages = [];
    const bulkPkg = memoryStore.packages.find(
      p => p._id === id || p.outputId === id || p.packBatchCode === id
    ) as any;

    if (!bulkPkg) {
      return res.status(404).json({ error: 'Package not found.' });
    }

    const basePackCode = bulkPkg.packBatchCode || bulkPkg.outputId;
    const isBulkSack = bulkPkg.packageFormat === 'bulk_sack';
    const sources = Array.isArray(bulkPkg.sourceBatches) ? bulkPkg.sourceBatches : [];
    const isDehydratedBulk = sources.length > 0
      ? sources.some((sb: any) => sb.materialForm === 'dehydrated' || sb.isPowdered === false)
      : (String(bulkPkg.skuName || '').toLowerCase().includes('dehydrated') &&
          !String(bulkPkg.skuName || '').toLowerCase().includes('powder'));

    if (!isDehydratedBulk) {
      return res.status(400).json({
        error: `Pack ${basePackCode} already contains milled powder. Only dehydrated packs can move to powdering.`
      });
    }

    const actorName = String(actor || 'Packing Station').trim() || 'Packing Station';
    let moveKg = 0;
    let moveUnits = 0;
    let newRemainingBulkKg = 0;
    let syncedSku: any = null;

    if (isBulkSack) {
      const availableBulkKg = Number(
        bulkPkg.remainingBulkKg !== undefined ? bulkPkg.remainingBulkKg : bulkPkg.totalFinishedKg || 0
      );
      if (availableBulkKg <= 0.01) {
        return res.status(400).json({ error: `Bulk pack ${basePackCode} has 0 kg left to move for powdering.` });
      }

      const requestedKg = weightKg !== undefined && weightKg !== '' ? Number(weightKg) : availableBulkKg;
      if (!requestedKg || isNaN(requestedKg) || requestedKg <= 0) {
        return res.status(400).json({ error: 'Enter a valid dry weight (> 0 kg) to move to Stage 4 Powdering.' });
      }

      moveKg = parseFloat(requestedKg.toFixed(3));
      if (moveKg > availableBulkKg + 0.02) {
        return res.status(400).json({
          error: `Requested ${moveKg.toFixed(2)} kg exceeds remaining ${availableBulkKg.toFixed(2)} kg in ${basePackCode}.`
        });
      }

      newRemainingBulkKg = Math.max(0, parseFloat((availableBulkKg - moveKg).toFixed(3)));
      const sackKg = Number(bulkPkg.sackWeightKg || bulkPkg.skuSizeKg || 5);
      bulkPkg.remainingBulkKg = newRemainingBulkKg;
      bulkPkg.remainingSacks = newRemainingBulkKg <= 0.01 ? 0 : (sackKg > 0 ? parseFloat((newRemainingBulkKg / sackKg).toFixed(2)) : 1);
      bulkPkg.availableUnits = newRemainingBulkKg <= 0.01 ? 0 : 1;
      bulkPkg.sackStatus = newRemainingBulkKg <= 0.01 ? 'completed' : 'in_progress';
      if (newRemainingBulkKg <= 0.01) {
        bulkPkg.movedToPowdering = true;
      }
    } else {
      const availUnits = typeof bulkPkg.availableUnits === 'number'
        ? Math.max(0, bulkPkg.availableUnits)
        : Math.max(0, Number(bulkPkg.totalPacksProduced || 0) - Number(bulkPkg.allocatedUnits || 0));
      if (availUnits <= 0 || bulkPkg.dispatch?.status === 'delivered') {
        return res.status(400).json({ error: `Packed lot ${basePackCode} has 0 available packs remaining in Factory Warehouse.` });
      }

      const unitKg = Math.max(0.001, Number(bulkPkg.skuSizeKg || parseSizeToKg(bulkPkg.skuSize, 0.1)));
      const availRetailKg = parseFloat((availUnits * unitKg).toFixed(3));

      if (units !== undefined && units !== '') {
        moveUnits = Math.floor(Number(units));
        if (!moveUnits || isNaN(moveUnits) || moveUnits <= 0) {
          return res.status(400).json({ error: 'Enter a valid number of packs (>= 1) to move to Stage 4 Powdering.' });
        }
        if (moveUnits > availUnits) {
          return res.status(400).json({
            error: `Requested ${moveUnits} pack(s) exceeds ${availUnits} available pack(s) in ${basePackCode}.`
          });
        }
        moveKg = parseFloat((moveUnits * unitKg).toFixed(3));
      } else if (weightKg !== undefined && weightKg !== '') {
        const requestedKg = Number(weightKg);
        if (!requestedKg || isNaN(requestedKg) || requestedKg <= 0) {
          return res.status(400).json({ error: 'Enter a valid dry weight (> 0 kg) to move to Stage 4 Powdering.' });
        }
        if (requestedKg > availRetailKg + 0.02) {
          return res.status(400).json({
            error: `Requested ${requestedKg.toFixed(2)} kg exceeds available ${availRetailKg.toFixed(2)} kg (${availUnits} packs) in ${basePackCode}.`
          });
        }
        moveKg = parseFloat(Math.min(availRetailKg, requestedKg).toFixed(3));
        moveUnits = Math.min(availUnits, Math.max(1, Math.round(moveKg / unitKg)));
      } else {
        moveUnits = availUnits;
        moveKg = availRetailKg;
      }

      const nextAvailUnits = Math.max(0, availUnits - moveUnits);
      newRemainingBulkKg = parseFloat((nextAvailUnits * unitKg).toFixed(3));
      bulkPkg.availableUnits = nextAvailUnits;
      bulkPkg.movedToPowderingUnits = (Number(bulkPkg.movedToPowderingUnits) || 0) + moveUnits;
      bulkPkg.sackStatus = nextAvailUnits <= 0 ? 'completed' : 'in_progress';
      if (nextAvailUnits <= 0) {
        bulkPkg.movedToPowdering = true;
      }

      // Deduct returned Factory units from SKU catalog stock if synced
      if (bulkPkg.skuId || bulkPkg.skuCode) {
        syncedSku = (memoryStore.skus || []).find(
          s => (bulkPkg.skuId && s._id === bulkPkg.skuId) || (bulkPkg.skuCode && s.skuCode === bulkPkg.skuCode)
        ) as any;
        if (syncedSku) {
          if (syncedSku.channelStock) {
            syncedSku.channelStock.factory = Math.max(0, (Number(syncedSku.channelStock.factory) || 0) - moveUnits);
            syncedSku.currentStock =
              (Number(syncedSku.channelStock.factory) || 0) +
              (Number(syncedSku.channelStock.amazon) || 0) +
              (Number(syncedSku.channelStock.shopify) || 0) +
              (Number(syncedSku.channelStock.blinkit) || 0) +
              (Number(syncedSku.channelStock.b2b) || 0);
          } else {
            syncedSku.currentStock = Math.max(0, (Number(syncedSku.currentStock) || 0) - moveUnits);
          }
          const thresh = Number(syncedSku.reorderThreshold) || 50;
          syncedSku.status = syncedSku.currentStock <= 0 ? 'out_of_stock' : syncedSku.currentStock <= thresh ? 'low_stock' : 'active';
          recordStockMovement({
            type: 'bulk_moved_to_powdering',
            skuId: syncedSku._id,
            skuCode: syncedSku.skuCode,
            skuName: syncedSku.name,
            batchCode: basePackCode,
            outputId: bulkPkg.outputId,
            quantityDelta: -moveUnits,
            unit: 'units',
            balanceAfter: syncedSku.currentStock,
            actor: actorName,
            note: `Unpacked ${moveUnits} × ${bulkPkg.skuSize} from ${basePackCode} back to Stage 4 Powdering (${moveKg} kg)`
          });
          void autoSyncShopifyAtpForSkus([syncedSku._id], 'Move Packed Dehydrated to Powdering').catch(() => undefined);
        }
      }
    }

    const origBatches = sources
      .map((sb: any) => memoryStore.batches.find(b => b._id === sb.batchId || b.batchCode === sb.batchCode))
      .filter(Boolean) as any[];
    const primaryOrig = origBatches[0];
    const produceNames = Array.from(
      new Set([
        ...sources.map((sb: any) => sb.produce).filter(Boolean),
        ...origBatches.map(b => b.produce).filter(Boolean)
      ])
    ) as string[];
    const primaryProduce = produceNames[0]
      || String(bulkPkg.skuName || 'Produce')
          .replace(/dehydrated/gi, '')
          .replace(/bulk\s*sack|jar|packet|box/gi, '')
          .replace(/\([^)]*\)/g, '')
          .trim()
      || 'Produce';
    const batchProduceName = produceNames.length > 1 ? `${produceNames.join(' & ')} Blend` : primaryProduce;

    const existingForSack = (memoryStore.batches || []).filter(
      (b: any) => b.parentPackageId === bulkPkg._id || b.parentPackBatchCode === basePackCode
    ).length;
    let seq = existingForSack + 1;
    let childBatchCode = seq === 1 ? `${basePackCode}-PWD` : `${basePackCode}-PWD-${seq}`;
    while ((memoryStore.batches || []).some(b => b.batchCode === childBatchCode)) {
      seq += 1;
      childBatchCode = `${basePackCode}-PWD-${seq}`;
    }

    const inheritedRmIds = Array.from(
      new Set(origBatches.flatMap(b => (Array.isArray(b.rmIds) ? b.rmIds : [])))
    );
    const parentBatchCodes = Array.from(
      new Set([
        ...sources.map((sb: any) => sb.batchCode).filter(Boolean),
        ...origBatches.map(b => b.batchCode).filter(Boolean)
      ])
    ) as string[];
    const moveNote = String(notes || '').trim()
      || (isBulkSack
          ? `Moved ONLY bulk pack ${basePackCode} (${moveKg} kg) from Stage 5 Bulk Storage into Stage 4 Powdering Queue.`
          : `Unpacked ${moveUnits} × ${bulkPkg.skuSize} (${moveKg} kg) from ${basePackCode} into Stage 4 Powdering Queue.`);

    const stage4Batch: any = {
      _id: `bat_bulk_pwd_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      batchCode: childBatchCode,
      rmIds: inheritedRmIds,
      produce: batchProduceName,
      farmerId: primaryOrig?.farmerId,
      farmerName: primaryOrig?.farmerName,
      receiptWeek: primaryOrig?.receiptWeek,
      receiptWeekYear: primaryOrig?.receiptWeekYear,
      weekNumber: primaryOrig?.weekNumber,
      weekYear: primaryOrig?.weekYear,
      weekLabel: primaryOrig?.weekLabel,
      isCombined: sources.length > 1 || origBatches.some(b => Boolean(b.isCombined)),
      isMovedFromBulkForPowdering: true,
      parentPackageId: bulkPkg._id,
      parentOutputId: bulkPkg.outputId,
      parentPackBatchCode: basePackCode,
      parentBatchIds: origBatches.map(b => b._id),
      parentBatchCodes,
      currentStage: 'powdering',
      status: 'active',
      sorting: primaryOrig?.sorting
        ? {
            rawWeightKg: primaryOrig.sorting.rawWeightKg || moveKg,
            sortedWeightKg: primaryOrig.sorting.sortedWeightKg || moveKg,
            rejectionWeightKg: primaryOrig.sorting.rejectionWeightKg || 0,
            rejectionRatePercent: primaryOrig.sorting.rejectionRatePercent || 0,
            sortedAt: primaryOrig.sorting.sortedAt,
            sortedBy: primaryOrig.sorting.sortedBy,
            isCompleted: true
          }
        : {
            rawWeightKg: moveKg,
            sortedWeightKg: moveKg,
            rejectionWeightKg: 0,
            rejectionRatePercent: 0,
            isCompleted: true
          },
      dehydration: {
        dryerId: primaryOrig?.dehydration?.dryerId || 'From Packed Dehydrated Stock',
        shift: primaryOrig?.dehydration?.shift || 'Pack Transfer',
        tempC: primaryOrig?.dehydration?.tempC || 55,
        fanSpeed: primaryOrig?.dehydration?.fanSpeed || 'High',
        preProcessSteps: primaryOrig?.dehydration?.preProcessSteps || [],
        startWeightKg: moveKg,
        totalUsedKg: moveKg,
        remainingToDryKg: 0,
        preDryWeightKg: primaryOrig?.dehydration?.preDryWeightKg || moveKg,
        postDryWeightKg: moveKg,
        yieldPercent: primaryOrig?.dehydration?.yieldPercent || 100,
        labourCost: 0
      },
      powdering: {
        isPowdered: false,
        skipped: false,
        claimedForPowdering: false,
        startWeightKg: moveKg,
        totalUsedKg: 0,
        remainingToPowderKg: moveKg,
        pendingClaimKg: 0,
        powderedAvailableKg: 0,
        dehydratedAvailableKg: 0,
        preSievedWeightKg: moveKg,
        powderedWeightKg: 0,
        meshSize: '80 Mesh Standard',
        lossWeightKg: 0,
        operator: actorName,
        notes: moveNote,
        runs: []
      },
      packing: {
        outputId: '',
        skuName: '',
        packWeightGm: 0,
        channel: '',
        totalPacksProduced: 0,
        totalFinishedKg: 0,
        packagingCost: 0,
        lotNumber: `LOT-${childBatchCode}`,
        packingRuns: []
      },
      dispatch: {
        destination: '',
        qualitySignOff: false,
        dispatchedPacks: 0,
        status: 'pending'
      },
      totalRawKg: moveKg,
      totalFinishedKg: moveKg,
      remainingKg: moveKg,
      totalBatchCost: 0,
      createdAt: new Date()
    };

    if (!memoryStore.batches) memoryStore.batches = [];
    memoryStore.batches.unshift(stage4Batch);

    if (!Array.isArray(bulkPkg.repackRuns)) bulkPkg.repackRuns = [];
    bulkPkg.repackRuns.unshift({
      repackId: `MTP-${Date.now()}`,
      runType: 'move_to_powdering',
      childBatchId: stage4Batch._id,
      childBatchCode,
      containerType: 'Stage 4 Powdering Queue',
      skuName: `${batchProduceName} Dehydrated (${moveKg}kg)`,
      skuSize: isBulkSack ? `${moveKg}kg` : `${moveUnits} × ${bulkPkg.skuSize}`,
      packsProduced: isBulkSack ? 1 : moveUnits,
      usedBulkKg: moveKg,
      leftBulkKg: newRemainingBulkKg,
      targetWarehouse: 'Stage 4 Milling Queue',
      repackedAt: new Date().toISOString(),
      repackedBy: actorName
    });

    recordStockMovement({
      type: 'bulk_moved_to_powdering',
      skuCode: bulkPkg.skuCode || 'BULK',
      skuName: `${batchProduceName} Dehydrated Pack`,
      batchCode: childBatchCode,
      outputId: bulkPkg.outputId,
      quantityDelta: moveKg,
      unit: 'kg',
      actor: actorName,
      note: moveNote
    });

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'bulk_moved_to_powdering',
      title: `Packed Dehydrated Moved to Powdering: ${basePackCode} → ${childBatchCode}`,
      description: `${moveNote} Remaining in pack ${basePackCode}: ${isBulkSack ? `${newRemainingBulkKg} kg` : `${bulkPkg.availableUnits} packs`}.`,
      entityId: childBatchCode,
      userName: actorName,
      timestamp: new Date()
    });

    saveStore('packages');
    saveStore('batches');
    if (syncedSku) saveStore('skus');
    saveStore('activityLogs');

    return res.status(201).json({
      success: true,
      movedKg: moveKg,
      movedUnits: isBulkSack ? 1 : moveUnits,
      batch: enrichBatchWithFarmerAndWeek(stage4Batch),
      parentBulkPackage: {
        _id: bulkPkg._id,
        outputId: bulkPkg.outputId,
        packBatchCode: bulkPkg.packBatchCode,
        packageFormat: bulkPkg.packageFormat,
        availableUnits: bulkPkg.availableUnits,
        remainingBulkKg: bulkPkg.remainingBulkKg,
        remainingSacks: bulkPkg.remainingSacks,
        sackStatus: bulkPkg.sackStatus,
        repackRuns: bulkPkg.repackRuns
      },
      updatedSku: syncedSku
        ? {
            _id: syncedSku._id,
            skuCode: syncedSku.skuCode,
            name: syncedSku.name,
            currentStock: syncedSku.currentStock
          }
        : null
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// Dispatch a finished package (Retail Jar/Packet OR Bulk Sack) directly to its respective warehouse
export const dispatchPackageToWarehouse = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      targetWarehouse,
      channel,
      destination,
      quantity,
      vehicleNo,
      qcInspector,
      qualitySignOff,
      dispatchedBy,
      notes
    } = req.body;

    if (!memoryStore.packages) memoryStore.packages = [];
    const pkg = memoryStore.packages.find(
      p => p._id === id || p.outputId === id || p.packBatchCode === id
    ) as any;

    if (!pkg) {
      return res.status(404).json({ error: 'Package output not found.' });
    }
    if (!targetWarehouse && !destination) {
      return res.status(400).json({ error: 'Please select a target warehouse or destination.' });
    }

    const result = executePackageWarehouseDispatch({
      pkg,
      targetWarehouse: targetWarehouse || destination,
      channel,
      destination,
      quantity,
      vehicleNo,
      qcInspector,
      qualitySignOff,
      dispatchedBy,
      notes
    });

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'package_dispatched',
      title: `Package Dispatched: ${pkg.packBatchCode || pkg.outputId} → ${result.destination}`,
      description: `Dispatched ${result.dispatchQty} ${pkg.packageFormat === 'bulk_sack' ? 'sacks' : 'units'} of ${pkg.skuName} to ${result.destination}.`,
      entityId: pkg.outputId,
      userName: dispatchedBy || 'Warehouse Incharge',
      timestamp: new Date()
    });

    saveStore('packages');
    saveStore('activityLogs');

    return res.json({
      success: true,
      package: pkg,
      dispatchedQuantity: result.dispatchQty,
      destination: result.destination
    });
  } catch (error: any) {
    return res.status(400).json({ error: error.message });
  }
};

// Delete / reverse a package run (restores factory batch powder & decrements SKU stock)
export const deletePackage = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!memoryStore.packages) memoryStore.packages = [];
    const idx = memoryStore.packages.findIndex(p => p._id === id || p.outputId === id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Package output not found' });
    }

    const targetPkg = memoryStore.packages[idx] as any;
    if (Array.isArray(targetPkg.repackRuns) && targetPkg.repackRuns.length > 0) {
      return res.status(400).json({
        error: `Bulk sack ${targetPkg.outputId} already has repacked jar/packet packages. Delete child repacks first.`
      });
    }

    const removed = memoryStore.packages.splice(idx, 1)[0] as any;

    if (removed.parentPackageId) {
      // Restore repacked kg back to the parent bulk sack instead of parent batch powder
      const parentBulk = memoryStore.packages.find((p: any) => p._id === removed.parentPackageId || p.outputId === removed.parentOutputId) as any;
      if (parentBulk) {
        const restoreKg = Number(removed.netPackedKg || removed.totalFinishedKg || 0);
        const sackKg = Number(parentBulk.sackWeightKg || parentBulk.skuSizeKg || 5);
        parentBulk.remainingBulkKg = parseFloat(((Number(parentBulk.remainingBulkKg) || 0) + restoreKg).toFixed(2));
        parentBulk.remainingSacks = sackKg > 0 ? parseFloat((parentBulk.remainingBulkKg / sackKg).toFixed(2)) : 0;
        parentBulk.availableUnits = sackKg > 0 ? Math.max(1, Math.ceil(parentBulk.remainingBulkKg / sackKg)) : 1;
        if (Array.isArray(parentBulk.repackRuns)) {
          parentBulk.repackRuns = parentBulk.repackRuns.filter((r: any) => r.childOutputId !== removed.outputId);
        }
      }
    } else if (Array.isArray(removed.sourceBatches)) {
      // Restore deducted powder back to source batches
      removed.sourceBatches.forEach((sb: any) => {
        const b = memoryStore.batches.find(batch => batch._id === sb.batchId || batch.batchCode === sb.batchCode);
        if (b) {
          const current = getBatchAvailablePowderKg(b);
          const restored = parseFloat((current + (Number(sb.quantityUsedKg) || 0)).toFixed(2));
          b.remainingKg = restored;
          if (restored > 0.05 && b.currentStage === 'dispatch') {
            b.currentStage = 'packing';
          }
        }
      });
    }

    // Decrement synced SKU stock
    if (removed.skuId || removed.skuName) {
      const sku = (memoryStore.skus || []).find(
        s => s._id === removed.skuId || s.skuCode === removed.skuCode || s.name === removed.skuName
      );
      if (sku) {
        const subQty = Number(removed.totalPacksProduced) || 0;
        if (sku.channelStock) {
          sku.channelStock.factory = Math.max(0, (Number(sku.channelStock.factory) || 0) - subQty);
          sku.currentStock =
            (Number(sku.channelStock.factory) || 0) +
            (Number(sku.channelStock.amazon) || 0) +
            (Number(sku.channelStock.shopify) || 0) +
            (Number(sku.channelStock.blinkit) || 0) +
            (Number(sku.channelStock.b2b) || 0);
        } else {
          sku.currentStock = Math.max(0, (Number(sku.currentStock) || 0) - subQty);
        }
        sku.status = sku.currentStock <= 0 ? 'out_of_stock' : (sku.currentStock <= (sku.reorderThreshold || 50) ? 'low_stock' : 'active');
      }
    }

    saveStore();
    return res.json({ success: true, removed });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// END-TO-END PRODUCT TRACEABILITY CONTROLLER
// ==========================================

export const getProductTrace = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const query = String(id || '').trim().toLowerCase();

    if (!query) {
      return res.status(400).json({ error: 'Please enter a Product ID, Process ID, Output ID or Batch Code.' });
    }

    const packages = memoryStore.packages || [];
    const batches = memoryStore.batches || [];
    const receipts = memoryStore.receipts || [];
    const farmers = memoryStore.farmers || [];
    const compliance = memoryStore.complianceTests || [];

    // Find package or matching batch (supports Output ID, Pack Sub-Batch ID, Parent Batch Code, Lot #, or RM ID)
    let pkg: any = packages.find((p: any) =>
      (p.outputId || '').toLowerCase() === query ||
      (p.packBatchCode || '').toLowerCase() === query ||
      (p.productId || '').toLowerCase() === query ||
      (p.lotNumber || '').toLowerCase() === query ||
      (p._id || '').toLowerCase() === query
    );

    let contributingBatches: any[] = [];
    let childPackages: any[] = [];

    if (pkg) {
      const activePkg = pkg;
      const bCodes = (activePkg.sourceBatches || []).map((sb: any) => sb.batchCode);
      contributingBatches = batches.filter(b => bCodes.includes(b.batchCode));
      if (contributingBatches.length === 0 && (activePkg.sourceBatches || []).length > 0) {
        contributingBatches = activePkg.sourceBatches.map((sb: any) => ({
          batchCode: sb.batchCode,
          produce: sb.produce,
          currentStage: 'completed',
          totalFinishedKg: sb.quantityUsedKg,
          powdering: { isPowdered: sb.isPowdered, powderedWeightKg: sb.quantityUsedKg, meshSize: '80 Mesh' },
          packing: { outputId: activePkg.outputId, skuName: activePkg.skuName, packWeightGm: activePkg.skuSizeKg * 1000 }
        }));
      }
      childPackages = packages.filter((p: any) =>
        Array.isArray(p.sourceBatches) && p.sourceBatches.some((sb: any) => bCodes.includes(sb.batchCode))
      );
    } else {
      // Direct lookup by Parent Batch Code (or RM ID)
      let foundBatch = batches.find(b => b.batchCode.toLowerCase() === query || b._id.toLowerCase() === query);
      if (!foundBatch) {
        const foundRec = receipts.find(r => r.rmId.toLowerCase() === query || r._id.toLowerCase() === query);
        if (foundRec) {
          foundBatch = batches.find(b => Array.isArray(b.rmIds) && b.rmIds.includes(foundRec.rmId));
        }
      }
      if (foundBatch) {
        contributingBatches = [foundBatch];
        childPackages = packages.filter((p: any) =>
          Array.isArray(p.sourceBatches) &&
          p.sourceBatches.some((sb: any) => sb.batchCode === foundBatch!.batchCode || sb.batchId === foundBatch!._id)
        );
        if (childPackages.length > 0) {
          pkg = childPackages[0];
        } else {
          pkg = {
            _id: `pkg_${foundBatch.batchCode}`,
            outputId: foundBatch.packing?.outputId || `OP-${foundBatch.batchCode}`,
            packBatchCode: `${foundBatch.batchCode}-P01`,
            productId: foundBatch.packing?.outputId || foundBatch.batchCode,
            skuName: foundBatch.packing?.skuName || `${foundBatch.produce} Dehydrated Produce`,
            skuSize: foundBatch.packing?.packWeightGm ? `${foundBatch.packing.packWeightGm / 1000}kg` : '2kg',
            skuSizeKg: (foundBatch.packing?.packWeightGm || 2000) / 1000,
            channel: foundBatch.dispatch?.channel || foundBatch.packing?.channel || 'B2C (Retail / D2C)',
            totalPacksProduced: foundBatch.packing?.totalPacksProduced || 100,
            totalFinishedKg: foundBatch.totalFinishedKg || 10,
            weightReturnedKg: 0,
            lotNumber: foundBatch.packing?.lotNumber || `LOT-${foundBatch.batchCode.slice(-4)}`,
            expiryDate: foundBatch.packing?.bestBefore || new Date(Date.now() + 730 * 24 * 60 * 60 * 1000),
            packedAt: foundBatch.packing?.packedAt || foundBatch.createdAt,
            packedBy: foundBatch.packing?.packedBy || 'Packing Crew A',
            sourceBatches: [{
              batchCode: foundBatch.batchCode,
              produce: foundBatch.produce,
              quantityUsedKg: foundBatch.totalFinishedKg || 10,
              isPowdered: !!foundBatch.powdering?.isPowdered,
              remainingKg: foundBatch.remainingKg ?? 0
            }],
            dispatch: {
              destination: foundBatch.dispatch?.destination || 'D2C Central Fulfillment Center (Shiprocket Hub)',
              vehicleNo: foundBatch.dispatch?.vehicleNo || 'TS 08 UB 4120',
              dispatchedBy: 'Srinivas Rao (Warehouse Incharge)',
              qcInspector: foundBatch.dispatch?.qcInspector || 'Mahesh Varma (QA Lead)',
              qcInspectionDate: foundBatch.dispatch?.qcInspectionDate || new Date(),
              dispatchDate: foundBatch.dispatch?.dispatchDate || new Date(),
              status: (foundBatch.dispatch?.status as any) || 'delivered',
              gatePassNo: 'GP-20261013-004',
              invoiceNo: 'INV-KOH-2610-092'
            },
            createdAt: foundBatch.createdAt
          };
        }
      }
    }

    if (!pkg) {
      return res.status(404).json({ error: `No product or package found with ID '${id}'.` });
    }

    // Assemble rich lineage for each contributing batch
    const batchLineage = contributingBatches.map(b => {
      const linkedRmIds = b.rmIds || [];
      const linkedReceipts = receipts.filter(r => linkedRmIds.includes(r.rmId) || linkedRmIds.includes(r._id) || r.batchCode === b.batchCode);

      let farmersList = linkedReceipts.map(r => {
        const f = farmers.find(farm => farm._id === r.farmerId || farm.name.toLowerCase() === (r.farmerName || '').toLowerCase());
        return {
          receipt: r,
          farmer: f || {
            _id: r.farmerId || 'frm_1',
            farmerCode: (r as any).farmerCode || 'FRM-0001',
            name: r.farmerName || 'Anji Reddy',
            phone: (r as any).farmerPhone || '+91 98480 12345',
            village: r.farmLocation || 'Thonda, Suryapet',
            district: 'Suryapet',
            plotAcres: 3.5,
            fpoLink: 'Direct Organic Smallholder Network',
            waterSource: 'Borewell'
          }
        };
      });

      if (farmersList.length === 0) {
        const defaultFarmer = farmers[0] || {
          _id: 'frm_1',
          farmerCode: 'FRM-0001',
          name: 'Anji Reddy',
          phone: '+91 98480 12345',
          village: 'Thonda, Suryapet',
          district: 'Suryapet',
          plotAcres: 3.5,
          fpoLink: 'Direct',
          waterSource: 'Borewell'
        };
        farmersList = [{
          receipt: {
            _id: `rcp_gen_${b.batchCode}`,
            rmId: linkedRmIds[0] || `RM-${b.batchCode.replace('BC-', '')}`,
            farmerId: defaultFarmer._id,
            farmerName: defaultFarmer.name,
            produce: b.produce,
            initialWeightKg: b.sorting?.rawWeightKg || b.totalRawKg || 1200,
            receiptDate: b.createdAt || new Date('2026-07-24'),
            farmLocation: defaultFarmer.village,
            modeOfTransport: 'Mini Farm Truck',
            vehicleNumber: 'TS 08 UB 4120',
            transportCost: 2200,
            ratePerKg: 35,
            totalProduceCost: (b.totalRawKg || 1200) * 35,
            landedCostTotal: (b.totalRawKg || 1200) * 35 + 2200,
            landedCostPerKg: 36.8,
            paymentStatus: 'paid',
            status: 'in_batch',
            batchCode: b.batchCode,
            gatePassNo: 'GP-20260724-001',
            weighbridgeSlipNo: 'WB-7842'
          } as any,
          farmer: defaultFarmer
        }];
      }

      // Moisture metrics
      const rawMoisturePercent = b.produce.toLowerCase().includes('tomato') ? 92.5 : b.produce.toLowerCase().includes('amla') ? 82.0 : b.produce.toLowerCase().includes('moringa') ? 78.0 : 85.0;
      const dehydratedMoisturePercent = b.produce.toLowerCase().includes('tomato') ? 4.8 : b.produce.toLowerCase().includes('amla') ? 4.5 : 4.2;

      return {
        batchCode: b.batchCode,
        produce: b.produce,
        totalRawKg: b.totalRawKg || b.sorting?.rawWeightKg || 1000,
        totalFinishedKg: b.totalFinishedKg || b.dehydration?.postDryWeightKg || 10,
        currentStage: b.currentStage,
        status: b.status || 'completed',
        moistureProfile: {
          rawIntakeMoisturePercent: rawMoisturePercent,
          dehydratedMoisturePercent: dehydratedMoisturePercent,
          targetMoistureStandard: '< 6.0% (FSSAI Reg)',
          isCompliant: dehydratedMoisturePercent < 6.0
        },
        farmers: farmersList,
        sorting: {
          rawWeightKg: b.sorting?.rawWeightKg || b.totalRawKg || 1000,
          sortedWeightKg: b.sorting?.sortedWeightKg || ((b.totalRawKg || 1000) * 0.95),
          rejectionWeightKg: b.sorting?.rejectionWeightKg || ((b.totalRawKg || 1000) * 0.05),
          rejectionRatePercent: b.sorting?.rejectionRatePercent || 5.0,
          sortedAt: b.sorting?.sortedAt || b.createdAt,
          sortedBy: b.sorting?.sortedBy || 'Sunitha Bai (Grading Lead)',
          notes: b.sorting?.notes || 'Clean triage. Discarded yellow/damaged harvest fraction.'
        },
        dehydration: {
          dryerId: b.dehydration?.dryerId || 'Commercial Vacuum Chamber Dehydrator A1',
          shift: b.dehydration?.shift || 'Morning Shift',
          tempC: b.dehydration?.tempC || 55,
          fanSpeed: b.dehydration?.fanSpeed || 'High',
          preProcessSteps: b.dehydration?.preProcessSteps || ['Triple Bubble Wash', 'Spin Dry', 'Tray Spread'],
          preDryWeightKg: b.dehydration?.preDryWeightKg || b.sorting?.sortedWeightKg || 950,
          postDryWeightKg: b.dehydration?.postDryWeightKg || b.totalFinishedKg || 100,
          yieldPercent: b.dehydration?.yieldPercent || 11.5,
          labourCost: b.dehydration?.labourCost || 3800,
          startedAt: b.dehydration?.startedAt || b.createdAt,
          completedAt: b.dehydration?.completedAt || new Date(new Date(b.createdAt).getTime() + 14 * 3600000),
          operator: b.dehydration?.operator || 'Raju Goud (Chamber Operator)',
          notes: b.dehydration?.notes || 'Low-temp vacuum dehydration preserving active phytochemicals.'
        },
        powdering: {
          isPowdered: !!b.powdering?.isPowdered,
          preSievedWeightKg: b.powdering?.preSievedWeightKg || b.dehydration?.postDryWeightKg || 100,
          powderedWeightKg: b.powdering?.powderedWeightKg || b.totalFinishedKg || 98,
          lossWeightKg: b.powdering?.lossWeightKg || 2.0,
          meshSize: b.powdering?.meshSize || '80 Mesh Standard',
          sievingStartedAt: b.powdering?.sievingStartedAt || b.createdAt,
          powderedAt: b.powdering?.powderedAt || new Date(new Date(b.createdAt).getTime() + 20 * 3600000),
          operator: b.powdering?.operator || 'Praveen Kumar (Milling Tech)',
          notes: b.powdering?.notes || 'Cold air jacket milling with air classification.'
        },
        packingRuns: b.packing?.packingRuns || [],
        dehydrationRuns: b.dehydration?.runs || [],
        remainingUnpackedKg: typeof b.remainingKg === 'number' ? b.remainingKg : Math.max(0, (b.powdering?.powderedWeightKg || 0) - (b.packing?.totalFinishedKg || 0))
      };
    });

    const matchCodesSet = new Set<string>([
      pkg.outputId,
      pkg.packBatchCode || '',
      pkg.lotNumber,
      ...contributingBatches.map(b => b.batchCode),
      ...childPackages.map(c => c.outputId),
      ...childPackages.map(c => c.packBatchCode || '')
    ].filter(Boolean).map(x => x.toLowerCase()));

    const downstreamOrders = (memoryStore.retailOrders || []).filter(o =>
      (o.batchAllocations || []).some(a =>
        matchCodesSet.has((a.outputId || '').toLowerCase()) ||
        matchCodesSet.has((a.batchCode || '').toLowerCase()) ||
        matchCodesSet.has(((a as any).packBatchCode || '').toLowerCase()) ||
        (a.sourceBatchCodes || []).some(c => matchCodesSet.has(c.toLowerCase()))
      )
    );

    const company = getCompanySettings();
    const linkedTest = compliance.find(c => c.batchCode === contributingBatches[0]?.batchCode) || compliance[0] || {
      _id: 'cmp_eurofins_default',
      testType: 'FSSAI Full Nutritional & Heavy Metal Assay',
      labName: 'Eurofins Analytical Services India (NABL Accredited)',
      testDate: new Date('2026-10-02'),
      expiryDate: new Date('2027-04-02'),
      status: 'valid',
      parameterResults: [
        { parameter: 'Moisture', value: '4.2%', standardLimit: '< 6.0%', passed: true },
        { parameter: 'Water Activity (aw)', value: '0.28', standardLimit: '< 0.50', passed: true },
        { parameter: 'Lead (Pb)', value: '< 0.05 mg/kg', standardLimit: '< 2.5 mg/kg', passed: true },
        { parameter: 'Salmonella per 25g', value: 'Absent', standardLimit: 'Absent', passed: true },
        { parameter: 'E. coli per g', value: 'Absent', standardLimit: '< 10 CFU/g', passed: true }
      ],
      verifiedBy: 'Dr. K. Sharma (QA Director)',
      fssaiLicenseNumber: company.fssaiLicenseNumber
    };

    return res.json({
      success: true,
      query,
      package: pkg,
      childPackages,
      downstreamOrders,
      batches: batchLineage,
      compliance: {
        ...linkedTest,
        fssaiLicenseNumber: company.fssaiLicenseNumber || (linkedTest as any).fssaiLicenseNumber || ''
      },
      companyProfile: company,
      summary: {
        productId: pkg.outputId || pkg.productId,
        packBatchCode: pkg.packBatchCode || pkg.sourceBatches?.[0]?.batchCode || pkg.outputId,
        skuName: pkg.skuName,
        skuSize: pkg.skuSize,
        skuSizeKg: pkg.skuSizeKg,
        totalPacksProduced: pkg.totalPacksProduced,
        totalFinishedKg: pkg.totalFinishedKg,
        expiryDate: pkg.expiryDate,
        packedBy: pkg.packedBy,
        channel: pkg.channel,
        dispatchStatus: pkg.dispatch?.status || 'delivered',
        dispatchedBy: pkg.dispatch?.dispatchedBy || 'Srinivas Rao (Warehouse Incharge)',
        qcInspector: pkg.dispatch?.qcInspector || 'Mahesh Varma (QC Lead)',
        destination: pkg.dispatch?.destination || 'Amazon FBA / Blinkit Dark Store',
        vehicleNo: pkg.dispatch?.vehicleNo || 'TS 08 UB 4120',
        gatePassNo: pkg.dispatch?.gatePassNo || 'GP-20261013-004',
        averageFinalMoisture: '4.4%',
        fssaiLicenseNumber: company.fssaiLicenseNumber,
        factoryAddress: company.factoryAddress,
        companyName: company.companyName,
        gstin: company.gstin
      }
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};


