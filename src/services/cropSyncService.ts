import { memoryStore, saveStore, IStoreCropMaster, IStoreCropProcessing, IStoreCropCycle } from './storeService';

const normalizeCropKey = (name: string): string => (name || '').trim().toLowerCase();

/**
 * Resolve farmer objects and synchronize farmer.crops array when farmerIds are explicitly saved for a crop.
 */
export const syncCropFarmers = (cropName: string, assignedFarmerIds?: string[]) => {
  const cleanCrop = (cropName || '').trim();
  if (!cleanCrop) return { farmerIds: [] as string[], farmerNames: [] as string[] };

  const farmers = memoryStore.farmers || [];

  if (Array.isArray(assignedFarmerIds)) {
    const idSet = new Set(assignedFarmerIds);
    farmers.forEach(f => {
      const hasCrop = (f.crops || []).some(c => normalizeCropKey(c) === normalizeCropKey(cleanCrop));
      if (idSet.has(f._id) && !hasCrop) {
        f.crops = [...(f.crops || []), cleanCrop];
        f.updatedAt = new Date();
      } else if (!idSet.has(f._id) && hasCrop) {
        f.crops = (f.crops || []).filter(c => normalizeCropKey(c) !== normalizeCropKey(cleanCrop));
        f.updatedAt = new Date();
      }
    });
  }

  // Build authoritative list from farmers who match assignedFarmerIds or have the crop in farmer.crops
  const matched = farmers.filter(f =>
    (Array.isArray(assignedFarmerIds) && assignedFarmerIds.includes(f._id)) ||
    (!Array.isArray(assignedFarmerIds) && (f.crops || []).some(c => normalizeCropKey(c) === normalizeCropKey(cleanCrop)))
  );

  return {
    farmerIds: matched.map(f => f._id),
    farmerNames: matched.map(f => f.name)
  };
};

/**
 * Sync a Factory Crop Processing Guideline into Procurement CropMaster (create or update).
 */
export const syncGuidelineToMaster = (cp: IStoreCropProcessing, explicitFarmerIds?: string[]) => {
  if (!memoryStore.cropMasters) memoryStore.cropMasters = [];
  const key = normalizeCropKey(cp.cropName);
  if (!key) return;

  const { farmerIds, farmerNames } = syncCropFarmers(
    cp.cropName,
    explicitFarmerIds !== undefined ? explicitFarmerIds : cp.assignedFarmerIds
  );

  cp.assignedFarmerIds = farmerIds;
  cp.assignedFarmerNames = farmerNames;

  let master = memoryStore.cropMasters.find(c => normalizeCropKey(c.cropName) === key);
  if (!master) {
    master = {
      _id: `crp_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      cropName: cp.cropName.trim(),
      category: cp.category || 'Vegetable',
      daysToHarvest: Number(cp.daysToHarvest) || 90,
      freshYieldPerAcreKg: Number(cp.freshYieldPerAcreKg) || 4000,
      dehydrationYieldPercent: Number(cp.yieldPercent) || 8.0,
      startMonth: cp.startMonth || '',
      endMonth: cp.endMonth || '',
      assignedFarmerIds: farmerIds,
      assignedFarmerNames: farmerNames,
      dehydrationTempC: cp.dehydrationTempC,
      dehydrationDurationHours: cp.dehydrationDurationHours,
      targetMoisturePercent: cp.targetMoisturePercent,
      millingMeshSize: cp.millingMeshSize,
      costPerAcreBreakdown: { seeds: 4000, inputs: 5000, labour: 7000, transport: 2500 },
      totalEstimatedCostPerAcre: 18500,
      marketRatePerKg: 35
    };
    memoryStore.cropMasters.push(master);
  } else {
    master.cropName = cp.cropName.trim();
    if (cp.category) master.category = cp.category;
    if (cp.daysToHarvest) master.daysToHarvest = Number(cp.daysToHarvest);
    if (cp.freshYieldPerAcreKg) master.freshYieldPerAcreKg = Number(cp.freshYieldPerAcreKg);
    if (cp.yieldPercent !== undefined) master.dehydrationYieldPercent = Number(cp.yieldPercent);
    if (cp.startMonth !== undefined) master.startMonth = cp.startMonth;
    if (cp.endMonth !== undefined) master.endMonth = cp.endMonth;
    master.assignedFarmerIds = farmerIds;
    master.assignedFarmerNames = farmerNames;
    master.dehydrationTempC = cp.dehydrationTempC;
    master.dehydrationDurationHours = cp.dehydrationDurationHours;
    master.targetMoisturePercent = cp.targetMoisturePercent;
    master.millingMeshSize = cp.millingMeshSize;
  }
};

/**
 * Sync a Procurement CropMaster into Factory Crop Processing Guidelines (create or update).
 */
export const syncMasterToGuideline = (master: IStoreCropMaster, explicitFarmerIds?: string[]) => {
  if (!memoryStore.cropProcessing) memoryStore.cropProcessing = [];
  const key = normalizeCropKey(master.cropName);
  if (!key) return;

  const { farmerIds, farmerNames } = syncCropFarmers(
    master.cropName,
    explicitFarmerIds !== undefined ? explicitFarmerIds : master.assignedFarmerIds
  );

  master.assignedFarmerIds = farmerIds;
  master.assignedFarmerNames = farmerNames;

  let cp = memoryStore.cropProcessing.find(c => normalizeCropKey(c.cropName) === key);
  if (!cp) {
    cp = {
      _id: `cp_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      cropName: master.cropName.trim(),
      category: master.category || 'Vegetable',
      daysToHarvest: master.daysToHarvest || 90,
      freshYieldPerAcreKg: master.freshYieldPerAcreKg || 4000,
      startMonth: master.startMonth || '',
      endMonth: master.endMonth || '',
      assignedFarmerIds: farmerIds,
      assignedFarmerNames: farmerNames,
      washTimeMin: 10,
      sliceThicknessMm: '3mm Slice',
      blanchingTempC: 80,
      dehydrationTempC: master.dehydrationTempC || 58,
      dehydrationDurationHours: master.dehydrationDurationHours || 12,
      targetMoisturePercent: master.targetMoisturePercent || 4.5,
      yieldPercent: Number(master.dehydrationYieldPercent) || 8.0,
      millingMeshSize: master.millingMeshSize || '80 Mesh Standard',
      laborHoursPerTon: 16,
      notes: 'Synced from Procurement Crop Master'
    };
    memoryStore.cropProcessing.unshift(cp);
  } else {
    cp.cropName = master.cropName.trim();
    cp.category = master.category;
    cp.daysToHarvest = master.daysToHarvest;
    cp.freshYieldPerAcreKg = master.freshYieldPerAcreKg;
    if (master.startMonth !== undefined) cp.startMonth = master.startMonth;
    if (master.endMonth !== undefined) cp.endMonth = master.endMonth;
    cp.assignedFarmerIds = farmerIds;
    cp.assignedFarmerNames = farmerNames;
    if (master.dehydrationYieldPercent !== undefined) cp.yieldPercent = Number(master.dehydrationYieldPercent);
    if (master.dehydrationTempC !== undefined) cp.dehydrationTempC = master.dehydrationTempC;
    if (master.dehydrationDurationHours !== undefined) cp.dehydrationDurationHours = master.dehydrationDurationHours;
    if (master.targetMoisturePercent !== undefined) cp.targetMoisturePercent = master.targetMoisturePercent;
    if (master.millingMeshSize !== undefined) cp.millingMeshSize = master.millingMeshSize;
  }
};

/**
 * Reconcile all crops and farmer assignments across Factory Crop Guidelines and Procurement Crop Masters.
 */
export const reconcileAllCropsAndFarmers = () => {
  if (!memoryStore.cropProcessing) memoryStore.cropProcessing = [];
  if (!memoryStore.cropMasters) memoryStore.cropMasters = [];
  if (!memoryStore.farmers) memoryStore.farmers = [];

  let changed = false;

  // Ensure every cropProcessing has a matching cropMaster and resolved farmers
  memoryStore.cropProcessing.forEach(cp => {
    const key = normalizeCropKey(cp.cropName);
    const master = memoryStore.cropMasters.find(m => normalizeCropKey(m.cropName) === key);

    // Resolve farmers that grow this crop (combine explicit IDs + farmer.crops)
    const matchingFarmers = memoryStore.farmers.filter(f =>
      (cp.assignedFarmerIds || []).includes(f._id) ||
      (master?.assignedFarmerIds || []).includes(f._id) ||
      (f.crops || []).some(c => normalizeCropKey(c) === key)
    );
    const fIds = matchingFarmers.map(f => f._id);
    const fNames = matchingFarmers.map(f => f.name);

    if (JSON.stringify(cp.assignedFarmerIds || []) !== JSON.stringify(fIds)) {
      cp.assignedFarmerIds = fIds;
      cp.assignedFarmerNames = fNames;
      changed = true;
    }

    if (!master) {
      syncGuidelineToMaster(cp, fIds);
      changed = true;
    } else {
      if (cp.startMonth && !master.startMonth) {
        master.startMonth = cp.startMonth;
        changed = true;
      } else if (!cp.startMonth && master.startMonth) {
        cp.startMonth = master.startMonth;
        changed = true;
      }
      if (cp.endMonth && !master.endMonth) {
        master.endMonth = cp.endMonth;
        changed = true;
      } else if (!cp.endMonth && master.endMonth) {
        cp.endMonth = master.endMonth;
        changed = true;
      }
      if (JSON.stringify(master.assignedFarmerIds || []) !== JSON.stringify(fIds)) {
        master.assignedFarmerIds = fIds;
        master.assignedFarmerNames = fNames;
        changed = true;
      }
    }
  });

  // Ensure every cropMaster has a matching cropProcessing
  memoryStore.cropMasters.forEach(master => {
    const key = normalizeCropKey(master.cropName);
    const cp = memoryStore.cropProcessing.find(c => normalizeCropKey(c.cropName) === key);
    if (!cp) {
      syncMasterToGuideline(master);
      changed = true;
    }
  });

  if (changed) {
    saveStore('cropProcessing');
    saveStore('cropMasters');
  }
};

/**
 * Enrich a CropCycle with live Factory Receipts and Production Batch progress.
 */
export const enrichCropCycleWithFactory = (cycle: IStoreCropCycle) => {
  const receipts = memoryStore.receipts || [];
  const batches = memoryStore.batches || [];
  const cropKey = normalizeCropKey(cycle.cropName);
  const guideline = (memoryStore.cropProcessing || []).find(c => normalizeCropKey(c.cropName) === cropKey);
  const master = (memoryStore.cropMasters || []).find(c => normalizeCropKey(c.cropName) === cropKey);

  // Receipts explicitly linked to this cycle OR matching farmer + produce on/after sowingDate
  const sowingMs = cycle.sowingDate ? new Date(cycle.sowingDate).getTime() : 0;
  const matchedReceipts = receipts.filter(r => {
    if (r.cycleId && r.cycleId === cycle._id) return true;
    if (!r.cycleId && r.farmerId === cycle.farmerId && normalizeCropKey(r.produce).includes(cropKey)) {
      const rMs = r.receiptDate ? new Date(r.receiptDate).getTime() : 0;
      return rMs >= sowingMs - 7 * 24 * 60 * 60 * 1000;
    }
    return false;
  });

  const deliveredToFactoryKg = matchedReceipts.reduce((sum, r) => sum + (Number(r.initialWeightKg) || 0), 0);
  const linkedReceiptIds = matchedReceipts.map(r => r.rmId);

  const matchedBatches = batches.filter(b =>
    (b.rmIds || []).some(rmId => linkedReceiptIds.includes(rmId))
  ).map(b => ({
    _id: b._id,
    batchCode: b.batchCode,
    currentStage: b.currentStage,
    status: b.status,
    totalRawKg: b.totalRawKg,
    totalFinishedKg: b.totalFinishedKg || b.powdering?.powderedWeightKg || 0
  }));

  const dehydrationYieldPercent = guideline?.yieldPercent || master?.dehydrationYieldPercent || 8.0;

  return {
    ...cycle,
    startMonth: cycle.startMonth || guideline?.startMonth || master?.startMonth || '',
    endMonth: cycle.endMonth || guideline?.endMonth || master?.endMonth || '',
    dehydrationYieldPercent,
    expectedPowderKg: Math.round((Number(cycle.estimatedYieldKg) || 0) * (dehydrationYieldPercent / 100)),
    deliveredToFactoryKg,
    linkedReceiptIds,
    factoryBatches: matchedBatches
  };
};
