import { Request, Response } from 'express';
import { memoryStore, saveStore } from '../services/storeService';
import {
  reconcileAllCropsAndFarmers,
  syncMasterToGuideline,
  enrichCropCycleWithFactory
} from '../services/cropSyncService';

export const getFarmers = async (req: Request, res: Response) => {
  try {
    const { status, excludePaused, activeOnly } = req.query;
    let farmers = memoryStore.farmers || [];

    if (status) {
      farmers = farmers.filter(f => String(f.status).toLowerCase() === String(status).toLowerCase());
    } else if (excludePaused === 'true' || excludePaused === '1' || activeOnly === 'true') {
      farmers = farmers.filter(f => String(f.status).toLowerCase() !== 'paused');
    }

    return res.json(farmers);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createFarmer = async (req: Request, res: Response) => {
  try {
    const {
      name,
      village,
      district,
      phone,
      plotAcres,
      crops,
      status,
      fpoLink,
      waterSource,
      waterAvailability,
      bankDetails,
      notes
    } = req.body;

    const count = (memoryStore.farmers || []).length + 14;
    const farmerCode = `FRM-${String(count).padStart(4, '0')}`;

    const newFarmer = {
      _id: `frm_${Date.now()}`,
      farmerCode,
      name: name || 'Farmer Partner',
      village: village || 'Hyderabad Area',
      district: district || 'Telangana',
      phone: phone || '+91 98000 00000',
      plotAcres: Number(plotAcres) || 1,
      crops: Array.isArray(crops) ? crops : crops ? [crops] : ['Amla'],
      status: (status || 'active') as 'active' | 'prospect' | 'paused',
      fpoLink: fpoLink || '',
      waterSource: waterSource || 'Borewell',
      waterAvailability: waterAvailability || 'Year-round',
      bankDetails: bankDetails || {
        accountHolderName: '',
        accountNumber: '',
        ifscCode: '',
        upiId: ''
      },
      notes: notes || '',
      createdAt: new Date()
    };

    if (!memoryStore.farmers) memoryStore.farmers = [];
    memoryStore.farmers.unshift(newFarmer);
    reconcileAllCropsAndFarmers();
    saveStore('farmers');
    return res.status(201).json(newFarmer);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateFarmer = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      name,
      village,
      district,
      phone,
      plotAcres,
      crops,
      status,
      fpoLink,
      waterSource,
      waterAvailability,
      bankDetails,
      notes
    } = req.body;

    const farmer = (memoryStore.farmers || []).find(f => f._id === id || f.farmerCode === id);
    if (!farmer) {
      return res.status(404).json({ error: 'Farmer not found' });
    }

    if (name !== undefined) farmer.name = name;
    if (village !== undefined) farmer.village = village;
    if (district !== undefined) farmer.district = district;
    if (phone !== undefined) farmer.phone = phone;
    if (plotAcres !== undefined) farmer.plotAcres = Number(plotAcres);
    if (crops !== undefined) farmer.crops = Array.isArray(crops) ? crops : [crops];
    if (status !== undefined) farmer.status = status;
    if (fpoLink !== undefined) farmer.fpoLink = fpoLink;
    if (waterSource !== undefined) farmer.waterSource = waterSource;
    if (waterAvailability !== undefined) farmer.waterAvailability = waterAvailability;
    if (bankDetails !== undefined) farmer.bankDetails = bankDetails;
    if (notes !== undefined) farmer.notes = notes;
    farmer.updatedAt = new Date();

    reconcileAllCropsAndFarmers();
    saveStore('farmers');
    return res.json(farmer);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteFarmer = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = memoryStore.farmers.findIndex(f => f._id === id || f.farmerCode === id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Farmer not found' });
    }
    const removed = memoryStore.farmers.splice(idx, 1)[0];
    saveStore();
    return res.json({ success: true, message: `Farmer ${removed.name} removed.` });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const getCropMasters = async (req: Request, res: Response) => {
  try {
    reconcileAllCropsAndFarmers();
    return res.json(memoryStore.cropMasters);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createCropMaster = async (req: Request, res: Response) => {
  try {
    const {
      cropName,
      category,
      daysToHarvest,
      freshYieldPerAcreKg,
      dehydrationYieldPercent,
      startMonth,
      endMonth,
      assignedFarmerIds,
      dehydrationTempC,
      dehydrationDurationHours,
      targetMoisturePercent,
      millingMeshSize,
      costPerAcreBreakdown,
      marketRatePerKg
    } = req.body;

    if (!cropName) {
      return res.status(400).json({ error: 'Crop name is required' });
    }

    const breakdown = costPerAcreBreakdown || { seeds: 4000, inputs: 5000, labour: 7000, transport: 2500 };
    const totalCost = Number(breakdown.seeds || 0) + Number(breakdown.inputs || 0) + Number(breakdown.labour || 0) + Number(breakdown.transport || 0);
    const explicitFarmerIds = Array.isArray(assignedFarmerIds) ? assignedFarmerIds : [];

    const newCrop = {
      _id: `crp_${Date.now()}`,
      cropName: cropName.trim(),
      category: category || 'Vegetable',
      daysToHarvest: Number(daysToHarvest) || 90,
      freshYieldPerAcreKg: Number(freshYieldPerAcreKg) || 4000,
      dehydrationYieldPercent: Number(dehydrationYieldPercent) || 8.0,
      startMonth: startMonth || '',
      endMonth: endMonth || '',
      assignedFarmerIds: explicitFarmerIds,
      assignedFarmerNames: [] as string[],
      dehydrationTempC: dehydrationTempC !== undefined ? Number(dehydrationTempC) : undefined,
      dehydrationDurationHours: dehydrationDurationHours !== undefined ? Number(dehydrationDurationHours) : undefined,
      targetMoisturePercent: targetMoisturePercent !== undefined ? Number(targetMoisturePercent) : undefined,
      millingMeshSize: millingMeshSize || undefined,
      costPerAcreBreakdown: breakdown,
      totalEstimatedCostPerAcre: totalCost || 18500,
      marketRatePerKg: Number(marketRatePerKg) || 30
    };

    syncMasterToGuideline(newCrop, explicitFarmerIds);
    memoryStore.cropMasters.push(newCrop);
    saveStore('cropMasters');
    saveStore('cropProcessing');
    saveStore('farmers');
    return res.status(201).json(newCrop);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateCropMaster = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const crop = memoryStore.cropMasters.find(c => c._id === id || c.cropName.toLowerCase() === id.toLowerCase());
    if (!crop) {
      return res.status(404).json({ error: 'Crop master not found' });
    }

    const {
      cropName,
      category,
      daysToHarvest,
      freshYieldPerAcreKg,
      dehydrationYieldPercent,
      startMonth,
      endMonth,
      assignedFarmerIds,
      dehydrationTempC,
      dehydrationDurationHours,
      targetMoisturePercent,
      millingMeshSize,
      costPerAcreBreakdown,
      marketRatePerKg
    } = req.body;

    if (cropName) crop.cropName = cropName.trim();
    if (category) crop.category = category;
    if (daysToHarvest !== undefined) crop.daysToHarvest = Number(daysToHarvest);
    if (freshYieldPerAcreKg !== undefined) crop.freshYieldPerAcreKg = Number(freshYieldPerAcreKg);
    if (dehydrationYieldPercent !== undefined) crop.dehydrationYieldPercent = Number(dehydrationYieldPercent);
    if (startMonth !== undefined) crop.startMonth = startMonth;
    if (endMonth !== undefined) crop.endMonth = endMonth;
    if (dehydrationTempC !== undefined) crop.dehydrationTempC = Number(dehydrationTempC);
    if (dehydrationDurationHours !== undefined) crop.dehydrationDurationHours = Number(dehydrationDurationHours);
    if (targetMoisturePercent !== undefined) crop.targetMoisturePercent = Number(targetMoisturePercent);
    if (millingMeshSize !== undefined) crop.millingMeshSize = millingMeshSize;
    if (costPerAcreBreakdown) {
      crop.costPerAcreBreakdown = costPerAcreBreakdown;
      crop.totalEstimatedCostPerAcre = Number(costPerAcreBreakdown.seeds || 0) +
                                      Number(costPerAcreBreakdown.inputs || 0) +
                                      Number(costPerAcreBreakdown.labour || 0) +
                                      Number(costPerAcreBreakdown.transport || 0);
    }
    if (marketRatePerKg !== undefined) crop.marketRatePerKg = Number(marketRatePerKg);

    syncMasterToGuideline(crop, Array.isArray(assignedFarmerIds) ? assignedFarmerIds : undefined);
    saveStore('cropMasters');
    saveStore('cropProcessing');
    saveStore('farmers');
    return res.json(crop);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteCropMaster = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = (memoryStore.cropMasters || []).findIndex(c => c._id === id || c.cropName.toLowerCase() === id.toLowerCase());
    if (idx === -1) return res.status(404).json({ error: 'Crop master not found' });
    const removed = memoryStore.cropMasters.splice(idx, 1)[0];
    if (memoryStore.cropProcessing) {
      memoryStore.cropProcessing = memoryStore.cropProcessing.filter(
        cp => cp.cropName.trim().toLowerCase() !== removed.cropName.trim().toLowerCase()
      );
      saveStore('cropProcessing');
    }
    saveStore('cropMasters');
    return res.json({ success: true, removed });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const getCropCycles = async (req: Request, res: Response) => {
  try {
    reconcileAllCropsAndFarmers();
    const enriched = (memoryStore.cropCycles || []).map(enrichCropCycleWithFactory);
    return res.json(enriched);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createCropCycle = async (req: Request, res: Response) => {
  try {
    const {
      farmerId,
      cropId,
      plotId,
      plotAcres,
      sowingDate,
      season,
      status,
      stages,
      cycleCosts,
      notes
    } = req.body;

    const farmer = memoryStore.farmers.find(f => f._id === farmerId || f.farmerCode === farmerId);
    const crop = memoryStore.cropMasters.find(c => c._id === cropId || c.cropName.toLowerCase() === String(cropId || '').toLowerCase()) ||
      memoryStore.cropMasters.find(c => c.cropName.toLowerCase() === String(req.body.cropName || '').toLowerCase());
    const guideline = (memoryStore.cropProcessing || []).find(c =>
      c.cropName.toLowerCase() === String(crop?.cropName || req.body.cropName || '').toLowerCase()
    );

    const sowing = new Date(sowingDate || Date.now());
    const days = crop ? crop.daysToHarvest : (guideline?.daysToHarvest || 90);
    const expectedHarvest = new Date(sowing.getTime() + days * 24 * 60 * 60 * 1000);
    const acres = Number(plotAcres) || 1;
    const estYield = crop ? crop.freshYieldPerAcreKg * acres : (guideline?.freshYieldPerAcreKg || 4000) * acres;

    const cycleCode = `CYC-${new Date().getFullYear()}-${String(memoryStore.cropCycles.length + 1).padStart(3, '0')}`;

    const parsedCosts = cycleCosts ? {
      seeds: cycleCosts.seeds ? Number(cycleCosts.seeds) : null,
      inputs: cycleCosts.inputs ? Number(cycleCosts.inputs) : null,
      labour: cycleCosts.labour ? Number(cycleCosts.labour) : null,
      mechanical: cycleCosts.mechanical ? Number(cycleCosts.mechanical) : null,
      other: cycleCosts.other ? Number(cycleCosts.other) : null
    } : undefined;

    const manualCostSum = parsedCosts
      ? (parsedCosts.seeds || 0) + (parsedCosts.inputs || 0) + (parsedCosts.labour || 0) + (parsedCosts.mechanical || 0) + (parsedCosts.other || 0)
      : 0;

    const newCycle = {
      _id: `cyc_${Date.now()}`,
      cycleCode,
      farmerId: farmer ? farmer._id : farmerId,
      farmerName: farmer ? farmer.name : (req.body.farmerName || 'Farmer Partner'),
      cropId: crop ? crop._id : cropId,
      cropName: crop ? crop.cropName : (req.body.cropName || guideline?.cropName || 'Custom Produce'),
      plotId: plotId || '',
      plotAcres: acres,
      sowingDate: sowing,
      expectedHarvestDate: expectedHarvest,
      estimatedYieldKg: estYield,
      actualYieldKg: 0,
      deliveredToFactoryKg: 0,
      linkedReceiptIds: [],
      season: season || 'Kharif',
      startMonth: crop?.startMonth || guideline?.startMonth || '',
      endMonth: crop?.endMonth || guideline?.endMonth || '',
      stages: stages || {},
      cycleCosts: parsedCosts,
      status: (status || 'growing') as 'planned' | 'growing' | 'harvested' | 'delayed',
      farmPurchases: [],
      totalCultivationCost: manualCostSum > 0 ? manualCostSum : (crop ? crop.totalEstimatedCostPerAcre * acres : 20000 * acres),
      notes: notes || ''
    };

    memoryStore.cropCycles.unshift(newCycle);
    saveStore('cropCycles');
    return res.status(201).json(enrichCropCycleWithFactory(newCycle));
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateCropCycle = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      farmerId,
      farmerName,
      cropId,
      cropName,
      plotId,
      plotAcres,
      sowingDate,
      season,
      status,
      actualHarvestDate,
      actualYieldKg,
      stages,
      cycleCosts,
      notes
    } = req.body;

    const cycle = memoryStore.cropCycles.find(c => c._id === id || c.cycleCode === id);
    if (!cycle) {
      return res.status(404).json({ error: 'Crop cycle not found' });
    }

    if (farmerId !== undefined) {
      cycle.farmerId = farmerId;
      const farmer = memoryStore.farmers.find(f => f._id === farmerId);
      if (farmer) cycle.farmerName = farmer.name;
    }
    if (farmerName !== undefined && farmerName) cycle.farmerName = farmerName;

    if (cropId !== undefined) {
      cycle.cropId = cropId;
      const crop = memoryStore.cropMasters.find(c => c._id === cropId);
      if (crop) {
        cycle.cropName = crop.cropName;
        cycle.startMonth = crop.startMonth || cycle.startMonth;
        cycle.endMonth = crop.endMonth || cycle.endMonth;
      }
    }
    if (cropName !== undefined && cropName) cycle.cropName = cropName;
    if (plotId !== undefined) cycle.plotId = plotId;
    if (plotAcres !== undefined) {
      cycle.plotAcres = Number(plotAcres) || 1;
      const crop = memoryStore.cropMasters.find(c => c._id === cycle.cropId || c.cropName === cycle.cropName);
      if (crop) cycle.estimatedYieldKg = crop.freshYieldPerAcreKg * cycle.plotAcres;
    }
    if (sowingDate !== undefined && sowingDate) {
      cycle.sowingDate = new Date(sowingDate);
      const crop = memoryStore.cropMasters.find(c => c._id === cycle.cropId || c.cropName === cycle.cropName);
      const days = crop ? crop.daysToHarvest : 90;
      cycle.expectedHarvestDate = new Date(cycle.sowingDate.getTime() + days * 24 * 60 * 60 * 1000);
    }
    if (season !== undefined) cycle.season = season;
    if (stages !== undefined) cycle.stages = stages;
    if (cycleCosts !== undefined) {
      const parsedCosts = {
        seeds: cycleCosts.seeds ? Number(cycleCosts.seeds) : null,
        inputs: cycleCosts.inputs ? Number(cycleCosts.inputs) : null,
        labour: cycleCosts.labour ? Number(cycleCosts.labour) : null,
        mechanical: cycleCosts.mechanical ? Number(cycleCosts.mechanical) : null,
        other: cycleCosts.other ? Number(cycleCosts.other) : null
      };
      cycle.cycleCosts = parsedCosts;
      const sum = (parsedCosts.seeds || 0) + (parsedCosts.inputs || 0) + (parsedCosts.labour || 0) + (parsedCosts.mechanical || 0) + (parsedCosts.other || 0);
      if (sum > 0) cycle.totalCultivationCost = sum;
    }
    if (status) cycle.status = status;
    if (actualHarvestDate) cycle.actualHarvestDate = new Date(actualHarvestDate);
    if (actualYieldKg !== undefined) cycle.actualYieldKg = Number(actualYieldKg);
    if (notes !== undefined) cycle.notes = notes;

    saveStore('cropCycles');
    return res.json(enrichCropCycleWithFactory(cycle));
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteCropCycle = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = (memoryStore.cropCycles || []).findIndex(c => c._id === id || c.cycleCode === id);
    if (idx === -1) return res.status(404).json({ error: 'Crop cycle not found' });
    const removed = memoryStore.cropCycles.splice(idx, 1)[0];
    saveStore('cropCycles');
    return res.json({ success: true, removed });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const addCyclePurchase = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { item, category, amount } = req.body;

    const cycle = memoryStore.cropCycles.find(c => c._id === id || c.cycleCode === id);
    if (!cycle) {
      return res.status(404).json({ error: 'Crop cycle not found' });
    }

    const purchase = {
      item,
      category,
      amount: Number(amount) || 0,
      date: new Date()
    };

    cycle.farmPurchases.push(purchase);
    cycle.totalCultivationCost += purchase.amount;

    saveStore();
    return res.json(cycle);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// Farm Partners / FPOs Controllers
// ==========================================
export const getFarmPartners = async (req: Request, res: Response) => {
  try {
    return res.json(memoryStore.farmPartners || []);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createFarmPartner = async (req: Request, res: Response) => {
  try {
    const { name, type, contact, location, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'Partner name is required' });

    const newPartner = {
      _id: `part_${Date.now()}`,
      name: name.trim(),
      type: type || 'FPO',
      contact: contact || '',
      location: location || '',
      notes: notes || '',
      createdAt: new Date(),
      updatedAt: new Date()
    };

    if (!memoryStore.farmPartners) memoryStore.farmPartners = [];
    memoryStore.farmPartners.unshift(newPartner);
    saveStore();
    return res.status(201).json(newPartner);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateFarmPartner = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const partner = (memoryStore.farmPartners || []).find(p => p._id === id);
    if (!partner) return res.status(404).json({ error: 'Partner not found' });

    const { name, type, contact, location, notes } = req.body;
    if (name) partner.name = name.trim();
    if (type) partner.type = type;
    if (contact !== undefined) partner.contact = contact;
    if (location !== undefined) partner.location = location;
    if (notes !== undefined) partner.notes = notes;
    partner.updatedAt = new Date();

    saveStore();
    return res.json(partner);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteFarmPartner = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = (memoryStore.farmPartners || []).findIndex(p => p._id === id);
    if (idx === -1) return res.status(404).json({ error: 'Partner not found' });
    const removed = memoryStore.farmPartners.splice(idx, 1)[0];
    saveStore();
    return res.json({ success: true, message: `Partner ${removed.name} removed.` });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// Farmer Plots Controllers
// ==========================================
export const getFarmerPlots = async (req: Request, res: Response) => {
  try {
    const { farmerId } = req.query;
    let plots = memoryStore.farmerPlots || [];
    if (farmerId) plots = plots.filter(p => p.farmerId === farmerId);
    return res.json(plots);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createFarmerPlot = async (req: Request, res: Response) => {
  try {
    const { farmerId, name, acres, soilType, irrigation } = req.body;
    if (!farmerId || !name) return res.status(400).json({ error: 'Farmer ID and Plot Name are required' });

    const newPlot = {
      _id: `plt_${Date.now()}`,
      farmerId,
      name: name.trim(),
      acres: Number(acres) || 1,
      soilType: soilType || 'Red soil',
      irrigation: irrigation || 'Drip',
      createdAt: new Date()
    };

    if (!memoryStore.farmerPlots) memoryStore.farmerPlots = [];
    memoryStore.farmerPlots.push(newPlot);
    saveStore();
    return res.status(201).json(newPlot);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteFarmerPlot = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = (memoryStore.farmerPlots || []).findIndex(p => p._id === id);
    if (idx === -1) return res.status(404).json({ error: 'Plot not found' });
    memoryStore.farmerPlots.splice(idx, 1);
    saveStore();
    return res.json({ success: true });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// Soil & Water Tests Controllers
// ==========================================
export const getSoilWaterTests = async (req: Request, res: Response) => {
  try {
    return res.json(memoryStore.soilWaterTests || []);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createSoilWaterTest = async (req: Request, res: Response) => {
  try {
    const { farmerId, testType, plotId, date, lab, results, notes } = req.body;
    if (!farmerId) return res.status(400).json({ error: 'Farmer ID is required' });

    const newTest = {
      _id: `test_${Date.now()}`,
      farmerId,
      testType: testType || 'soil',
      plotId: plotId || '',
      date: date || new Date().toISOString().slice(0, 10),
      lab: lab || 'Certified Agricultural Lab',
      results: results || {},
      notes: notes || '',
      createdAt: new Date(),
      updatedAt: new Date()
    };

    if (!memoryStore.soilWaterTests) memoryStore.soilWaterTests = [];
    memoryStore.soilWaterTests.unshift(newTest);
    saveStore();
    return res.status(201).json(newTest);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteSoilWaterTest = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = (memoryStore.soilWaterTests || []).findIndex(t => t._id === id);
    if (idx === -1) return res.status(404).json({ error: 'Test not found' });
    memoryStore.soilWaterTests.splice(idx, 1);
    saveStore();
    return res.json({ success: true });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// Farm Activity Log Controllers
// ==========================================
export const getFarmActivities = async (req: Request, res: Response) => {
  try {
    const { farmerId, activityType } = req.query;
    let activities = memoryStore.farmActivities || [];
    if (farmerId) activities = activities.filter(a => a.farmerId === farmerId);
    if (activityType) activities = activities.filter(a => a.activityType === activityType);
    return res.json(activities);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createFarmActivity = async (req: Request, res: Response) => {
  try {
    const {
      farmerId,
      cycleId,
      plotId,
      activityType,
      date,
      description,
      product,
      qty,
      unit,
      cost,
      variety,
      cycleStage,
      remarks,
      media,
      flagContent,
      crop,
      notes
    } = req.body;

    if (!farmerId) return res.status(400).json({ error: 'Farmer ID is required' });

    const newActivity = {
      _id: `act_${Date.now()}`,
      farmerId,
      cycleId: cycleId || '',
      plotId: plotId || '',
      activityType: activityType || 'soil_prep',
      date: date || new Date().toISOString().slice(0, 10),
      description: description || remarks || 'Field activity logged',
      product: product || '',
      qty: qty || '',
      unit: unit || '',
      cost: Number(cost) || 0,
      variety: variety || '',
      cycleStage: cycleStage || '',
      remarks: remarks || '',
      media: media || [],
      flagContent: Boolean(flagContent),
      crop: crop || '',
      notes: notes || remarks || '',
      createdAt: new Date(),
      updatedAt: new Date()
    };

    if (!memoryStore.farmActivities) memoryStore.farmActivities = [];
    memoryStore.farmActivities.unshift(newActivity);
    saveStore();
    return res.status(201).json(newActivity);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteFarmActivity = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = (memoryStore.farmActivities || []).findIndex(a => a._id === id);
    if (idx === -1) return res.status(404).json({ error: 'Activity not found' });
    memoryStore.farmActivities.splice(idx, 1);
    saveStore();
    return res.json({ success: true });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// ==========================================
// Crop Diagnoses Controllers
// ==========================================
export const getCropDiagnoses = async (req: Request, res: Response) => {
  try {
    return res.json(memoryStore.cropDiagnoses || []);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createCropDiagnosis = async (req: Request, res: Response) => {
  try {
    const { farmerId, crop, stage, symptoms, photoUrl, diagnosis } = req.body;
    const newDiag = {
      _id: `diag_${Date.now()}`,
      farmerId: farmerId || '',
      crop: crop || 'General Crop',
      stage: stage || 'Growing',
      symptoms: symptoms || '',
      photoUrl: photoUrl || '',
      diagnosis: diagnosis || 'Organic treatment recommendation generated.',
      createdAt: new Date()
    };

    if (!memoryStore.cropDiagnoses) memoryStore.cropDiagnoses = [];
    memoryStore.cropDiagnoses.unshift(newDiag);
    saveStore();
    return res.status(201).json(newDiag);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

