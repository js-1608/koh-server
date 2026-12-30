import webhookRoutes from './webhookRoutes';
import { Router } from 'express';
import { uploadMedia } from '../middleware/uploadMiddleware';
import {
  login,
  getAuthMode,
  requestLoginOtp,
  verifyLoginOtp,
  getMe,
  getAllUsers,
  createUser,
  updateUser,
  deleteUser
} from '../controllers/authController';
import {
  getProductionStats,
  getReceipts,
  createReceipt,
  updateReceipt,
  getBatches,
  createBatch,
  updateBatch,
  deleteBatch,
  updateBatchStage,
  saveBatchCOA,
  getInventory,
  upsertFactoryPowder,
  importOpeningFactoryPowder,
  getEquipment,
  createEquipment,
  updateEquipment,
  getCropProcessing,
  createCropProcessing,
  updateCropProcessing,
  deleteCropProcessing,
  getShiftSchedules,
  createShiftSchedule,
  updateShiftSchedule,
  getShiftSetups,
  createShiftSetup,
  updateShiftSetup,
  getFactoryAnalysis,
  claimPowderingBatches,
  updatePowderingBatch,
  finalizePowderingBatches,
  combinePowderingBatches,
  validateCombineBatches,
  combineMixtureBatches,
  moveDehydratedBatchToPowdering,
  getRecipes,
  createRecipe,
  updateRecipe,
  deleteRecipe,
  getPackages,
  createPackage,
  repackBulkPackage,
  repowderBulkPackage,
  moveBulkPackToPowdering,
  dispatchPackageToWarehouse,
  deletePackage,
  getProductTrace
} from '../controllers/productionController';
import {
  getFarmers,
  createFarmer,
  updateFarmer,
  deleteFarmer,
  getCropMasters,
  createCropMaster,
  updateCropMaster,
  deleteCropMaster,
  getCropCycles,
  createCropCycle,
  updateCropCycle,
  deleteCropCycle,
  addCyclePurchase,
  getFarmPartners,
  createFarmPartner,
  updateFarmPartner,
  deleteFarmPartner,
  getFarmerPlots,
  createFarmerPlot,
  deleteFarmerPlot,
  getSoilWaterTests,
  createSoilWaterTest,
  deleteSoilWaterTest,
  getFarmActivities,
  createFarmActivity,
  deleteFarmActivity,
  getCropDiagnoses,
  createCropDiagnosis
} from '../controllers/procurementController';
import {
  getUtilityStock,
  createUtilityStock,
  updateUtilityStock,
  adjustStock,
  deleteUtilityStock,
  getVendors,
  createVendor,
  updateVendor,
  deleteVendor,
  getPurchaseOrders,
  createPurchaseOrder,
  updatePurchaseOrder,
  deletePurchaseOrder
} from '../controllers/utilityController';
import {
  getSkus,
  createSku,
  updateSku,
  updateSkuChannels,
  deleteSku,
  syncShopifyCatalog,
  pushAtpToShopify,
  syncAmazonCatalog,
  syncAllChannels,
  getChannelStatus,
  getComplianceTests,
  createComplianceTest
} from '../controllers/catalogController';
import {
  getFactoryWarehouseStock,
  getRetailOrders,
  createRetailOrder,
  packAndAllocateOrder,
  updateRetailOrderStatus,
  processOrderReturn,
  traceRetailOrder,
  traceBatchRecall,
  syncChannelOrders,
  ingestChannelOrderWebhook,
  deleteRetailOrder,
  transferChannelStock,
  getStockMovements,
  getStructuredInventorySummary
} from '../controllers/retailDispatchController';
import {
  getContentItems,
  createContentItem,
  updateContentItem,
  getCalendarPosts,
  scheduleCalendarPost,
  updateCalendarPost,
  deleteCalendarPost,
  publishCalendarPost,
  getSocialConnections,
  uploadMediaFiles,
  getUploadedMediaList,
  deleteUploadedMedia,
  getShoots,
  createShoot,
  updateShoot,
  deleteShoot,
  getShootClips,
  createShootClip,
  updateShootClip,
  deleteShootClip,
  linkClipToContent,
  getInfluencers,
  fetchInfluencerProfile,
  createInfluencer,
  updateInfluencer,
  deleteInfluencer,
  getCollabPipeline,
  createCollab,
  updateCollab,
  updateCollabPayment,
  addCollabPaymentInstallment,
  deleteCollabPaymentInstallment,
  updateCollabMetrics,
  deleteCollab,
  fetchPostStats,
  refreshCollabStats,
  getInfluencerPayments,
  generateInfluencerScripts,
  generateAiCalendar,
  getStatics,
  createStatic,
  updateStatic,
  getAdCreatives,
  createAdCreative,
  updateAdCreative,
  deleteAdCreative,
  launchAdCreative,
  getAdConnections,
  getPaidAds,
  createPaidAd,
  updatePaidAd,
  getOrganicAnalytics,
  getOrganicPosts,
  syncOrganicAnalytics,
  getOrganicLeaderboards,
  getOrganicBestTimes,
  updateOrganicCustomStats,
  getOrganicConnectionStatus,
  getAdAnalyticsSummary,
  syncPaidAdsController,
  getShopifyStatus,
  testShopifyConnectionHandler,
  syncCollabShopifySales,
  syncAllCollabsShopifySales,
  getCollabShopifyOrders
} from '../controllers/marketingController';
import {
  getCompanyProfile,
  updateCompanyProfile,
  updateSmtpProfile,
  testSmtpProfile,
  getCustomDispatchChannels,
  upsertCustomDispatchChannel,
  deleteCustomDispatchChannel
} from '../controllers/settingsController';
import {
  getPayments,
  createPayment,
  payPayment
} from '../controllers/paymentController';
import {
  getExpenses,
  createExpense,
  updateExpense,
  deleteExpense
} from '../controllers/expenseController';
import {
  getPackaging,
  createPackaging,
  updatePackaging,
  deletePackaging
} from '../controllers/packagingController';
import {
  getB2BLeads,
  createB2BLead,
  updateB2BLead,
  getB2BOrders,
  createB2BOrder,
  updateB2BOrder
} from '../controllers/b2bController';
import {
  getNpdProducts,
  createNpdProduct,
  updateNpdStage,
  promoteNpdToSku
} from '../controllers/npdController';
import {
  getPlanningScenario,
  savePlanningScenario,
  getDemandPlans,
  saveDemandPlan,
  deleteDemandPlan,
  acceptDemandPlan,
  rejectDemandPlan,
  getAIMixRecommendation,
  pushProductionPlan,
  pushCultivationPlan,
  getPlanningScenarios
} from '../controllers/planningController';
import {
  getPnlEntries,
  getPnlByMonth,
  updatePnlEntry
} from '../controllers/financeController';
import {
  getActivityLogs,
  getFounderDashboardStats
} from '../controllers/userController';
import {
  getWorkers,
  createWorker,
  deleteWorker,
  getTodayAttendance,
  checkInWorker,
  checkOutWorker,
  bulkCheckInWorkers,
  bulkCheckOutWorkers,
  getAllAttendanceLogs,
  getMonthlyWages,
  getWorkerAttendanceLogs
} from '../controllers/attendanceController';
import { getDatabaseStats, persistAllToDb } from '../services/dbService';

const router = Router();

// Authentication & RBAC User Management
router.get('/auth/mode', getAuthMode);
router.post('/auth/request-otp', requestLoginOtp);
router.post('/auth/verify-otp', verifyLoginOtp);
router.post('/auth/login', login);
router.get('/auth/me', getMe);
router.get('/users', getAllUsers);
router.post('/users', createUser);
router.patch('/users/:id', updateUser);
router.delete('/users/:id', deleteUser);

// Attendance Module (Factory Floor & Admin Management)
router.get('/attendance/workers', getWorkers);
router.post('/attendance/workers', createWorker);
router.delete('/attendance/workers/:id', deleteWorker);
router.get('/attendance/workers/:id/logs', getWorkerAttendanceLogs);
router.get('/attendance/today', getTodayAttendance);
router.post('/attendance/checkin', checkInWorker);
router.post('/attendance/checkout', checkOutWorker);
router.post('/attendance/bulk-checkin', bulkCheckInWorkers);
router.post('/attendance/bulk-checkout', bulkCheckOutWorkers);
router.get('/attendance/logs', getAllAttendanceLogs);
router.get('/attendance/monthly', getMonthlyWages);


// Dashboard Summary & Audit Trail
router.get('/dashboard/stats', getFounderDashboardStats);
router.get('/activity-logs', getActivityLogs);


// Production Module (6-Stage Factory)
router.get('/production/stats', getProductionStats);
router.get('/production/receipts', getReceipts);
router.post('/production/receipts', createReceipt);
router.patch('/production/receipts/:id', updateReceipt);
router.get('/production/batches', getBatches);
router.post('/production/batches', createBatch);
router.patch('/production/batches/:id', updateBatch);
router.delete('/production/batches/:id', deleteBatch);
router.patch('/production/batches/:id/stage', updateBatchStage);
router.patch('/production/batches/:id/coa', saveBatchCOA);
router.post('/production/batches/:id/coa', saveBatchCOA);
router.get('/production/inventory', getInventory);
router.post('/production/factory-powder', upsertFactoryPowder);
router.post('/production/factory-powder/bulk', importOpeningFactoryPowder);
router.get('/production/factory-analysis', getFactoryAnalysis);

// Powdering Stage Multi-Batch Operations
router.post('/production/powdering/claim', claimPowderingBatches);
router.patch('/production/powdering/:id', updatePowderingBatch);
router.post('/production/powdering/finalize', finalizePowderingBatches);
router.post('/production/powdering/validate-combine', validateCombineBatches);
router.post('/production/powdering/combine', combinePowderingBatches);
router.post('/production/powdering/combine-mixture', combineMixtureBatches);
router.post('/production/batches/:id/move-to-powdering', moveDehydratedBatchToPowdering);

// Recipes Book (Mixture Proportions set by Admin)
router.get('/production/recipes', getRecipes);
router.post('/production/recipes', createRecipe);
router.patch('/production/recipes/:id', updateRecipe);
router.delete('/production/recipes/:id', deleteRecipe);

// Packing Stage Multi-Batch Mixing & Output Management
router.get('/production/packages', getPackages);
router.post('/production/packages', createPackage);
router.post('/production/packages/:id/repack', repackBulkPackage);
router.post('/production/packages/:id/repowder', repowderBulkPackage);
router.post('/production/packages/:id/move-to-powdering', moveBulkPackToPowdering);
router.post('/production/packages/:id/dispatch', dispatchPackageToWarehouse);
router.delete('/production/packages/:id', deletePackage);

// Product History & Complete Lineage Traceability
router.get('/production/trace/:id', getProductTrace);

// Retail Dispatch Inventory Tracking (Factory Warehouse, FEFO Allocation, Recall & Returns)
router.get('/retail-dispatch/factory-stock', getFactoryWarehouseStock);
router.get('/retail-dispatch/suryapet-stock', getFactoryWarehouseStock);
router.get('/retail-dispatch/orders', getRetailOrders);
router.post('/retail-dispatch/orders', createRetailOrder);
router.post('/retail-dispatch/orders/:id/pack', packAndAllocateOrder);
router.patch('/retail-dispatch/orders/:id/status', updateRetailOrderStatus);
router.post('/retail-dispatch/orders/:id/return', processOrderReturn);
router.delete('/retail-dispatch/orders/:id', deleteRetailOrder);
router.post('/retail-dispatch/sync-channels', syncChannelOrders);
router.get('/retail-dispatch/trace/order/:orderNumber', traceRetailOrder);
router.get('/retail-dispatch/trace/batch/:batchQuery', traceBatchRecall);
router.post('/webhooks/orders/:channel', ingestChannelOrderWebhook);

// Structured 4-Layer Inventory Ledger & Factory -> Channel Stock Transfers
router.post('/inventory/transfer-channel', transferChannelStock);
router.get('/inventory/movements', getStockMovements);
router.get('/inventory/structured-summary', getStructuredInventorySummary);

// Equipment Sub-Module
router.get('/production/equipment', getEquipment);
router.post('/production/equipment', createEquipment);
router.patch('/production/equipment/:id', updateEquipment);

// Crop Processing Sub-Module
router.get('/production/crop-processing', getCropProcessing);
router.post('/production/crop-processing', createCropProcessing);
router.patch('/production/crop-processing/:id', updateCropProcessing);
router.delete('/production/crop-processing/:id', deleteCropProcessing);

// Shift Schedule Sub-Module
router.get('/production/shift-schedules', getShiftSchedules);
router.post('/production/shift-schedules', createShiftSchedule);
router.patch('/production/shift-schedules/:id', updateShiftSchedule);

// Shift Setup Sub-Module
router.get('/production/shift-setups', getShiftSetups);
router.post('/production/shift-setups', createShiftSetup);
router.patch('/production/shift-setups/:id', updateShiftSetup);

// Procurement Module (Farmers, Crops & Cycles)
router.get('/procurement/farmers', getFarmers);
router.post('/procurement/farmers', createFarmer);
router.patch('/procurement/farmers/:id', updateFarmer);
router.delete('/procurement/farmers/:id', deleteFarmer);

router.get('/procurement/crop-masters', getCropMasters);
router.post('/procurement/crop-masters', createCropMaster);
router.patch('/procurement/crop-masters/:id', updateCropMaster);
router.delete('/procurement/crop-masters/:id', deleteCropMaster);

router.get('/procurement/crop-cycles', getCropCycles);
router.post('/procurement/crop-cycles', createCropCycle);
router.patch('/procurement/crop-cycles/:id', updateCropCycle);
router.delete('/procurement/crop-cycles/:id', deleteCropCycle);
router.post('/procurement/crop-cycles/:id/purchase', addCyclePurchase);

router.get('/procurement/partners', getFarmPartners);
router.post('/procurement/partners', createFarmPartner);
router.patch('/procurement/partners/:id', updateFarmPartner);
router.delete('/procurement/partners/:id', deleteFarmPartner);

router.get('/procurement/plots', getFarmerPlots);
router.post('/procurement/plots', createFarmerPlot);
router.delete('/procurement/plots/:id', deleteFarmerPlot);

router.get('/procurement/soil-water-tests', getSoilWaterTests);
router.post('/procurement/soil-water-tests', createSoilWaterTest);
router.delete('/procurement/soil-water-tests/:id', deleteSoilWaterTest);

router.get('/procurement/activities', getFarmActivities);
router.post('/procurement/activities', createFarmActivity);
router.delete('/procurement/activities/:id', deleteFarmActivity);

router.get('/procurement/diagnoses', getCropDiagnoses);
router.post('/procurement/diagnoses', createCropDiagnosis);

// Inventory & Utility Module (Stock, Vendors & Purchase Orders)
router.get('/inventory/stock', getUtilityStock);
router.post('/inventory/stock', createUtilityStock);
router.patch('/inventory/stock/:id', updateUtilityStock);
router.post('/inventory/stock/:id/adjust', adjustStock);
router.delete('/inventory/stock/:id', deleteUtilityStock);

router.get('/inventory/vendors', getVendors);
router.post('/inventory/vendors', createVendor);
router.patch('/inventory/vendors/:id', updateVendor);
router.delete('/inventory/vendors/:id', deleteVendor);

router.get('/inventory/purchase-orders', getPurchaseOrders);
router.post('/inventory/purchase-orders', createPurchaseOrder);
router.patch('/inventory/purchase-orders/:id', updatePurchaseOrder);
router.delete('/inventory/purchase-orders/:id', deletePurchaseOrder);

// Catalog Module
router.get('/catalog/skus', getSkus);
router.post('/catalog/skus', createSku);
router.patch('/catalog/skus/:id', updateSku);
router.patch('/catalog/skus/:id/channels', updateSkuChannels);
router.delete('/catalog/skus/:id', deleteSku);
router.post('/catalog/sync-shopify', syncShopifyCatalog);
router.post('/catalog/push-shopify', pushAtpToShopify);
router.post('/catalog/sync-amazon', syncAmazonCatalog);
router.post('/catalog/sync-all', syncAllChannels);
router.get('/catalog/channel-status', getChannelStatus);
router.get('/skus', getSkus);
router.post('/skus', createSku);
router.patch('/skus/:id', updateSku);
router.patch('/skus/:id/channels', updateSkuChannels);
router.delete('/skus/:id', deleteSku);
router.get('/catalog/compliance', getComplianceTests);
router.post('/catalog/compliance', createComplianceTest);

// Marketing Module - Content & Calendar Scheduling (LinkedIn, Meta, YouTube)
router.get('/marketing/calendar/connections', getSocialConnections);
router.post('/marketing/calendar/upload', uploadMedia.array('files', 10), uploadMediaFiles);
router.post('/upload', uploadMedia.array('files', 10), uploadMediaFiles);
router.get('/marketing/calendar', getCalendarPosts);
router.post('/marketing/calendar/schedule', scheduleCalendarPost);
router.patch('/marketing/calendar/:id', updateCalendarPost);
router.delete('/marketing/calendar/:id', deleteCalendarPost);
router.post('/marketing/calendar/:id/publish', publishCalendarPost);

router.get('/marketing/content', getContentItems);
router.post('/marketing/content', createContentItem);
router.patch('/marketing/content/:id', updateContentItem);

// Shoots & Library
router.get('/marketing/shoots/sessions', getShoots);
router.post('/marketing/shoots/sessions', createShoot);
router.patch('/marketing/shoots/sessions/:id', updateShoot);
router.delete('/marketing/shoots/sessions/:id', deleteShoot);

router.get('/marketing/uploads', getUploadedMediaList);
router.delete('/marketing/uploads/:filename', deleteUploadedMedia);
router.post('/marketing/shoots/upload', uploadMedia.array('files', 10), uploadMediaFiles);

router.get('/marketing/shoots', getShootClips); // Footage library
router.post('/marketing/shoots', createShootClip);
router.get('/marketing/shoots/library', getShootClips);
router.post('/marketing/shoots/library', createShootClip);
router.patch('/marketing/shoots/library/:id', updateShootClip);
router.delete('/marketing/shoots/library/:id', deleteShootClip);
router.post('/marketing/shoots/link-content', linkClipToContent);

// Organic Channel & Granular Post Analytics
router.get('/marketing/organic-analytics', getOrganicAnalytics);
router.get('/marketing/organic-analytics/posts', getOrganicPosts);
router.post('/marketing/organic-analytics/sync', syncOrganicAnalytics);
router.get('/marketing/organic-analytics/leaderboards', getOrganicLeaderboards);
router.get('/marketing/organic-analytics/best-times', getOrganicBestTimes);
router.post('/marketing/organic-analytics/custom-stats', updateOrganicCustomStats);
router.get('/marketing/organic-analytics/connections', getOrganicConnectionStatus);

// Influencers & Collab Pipeline
router.get('/marketing/influencers', getInfluencers);
router.post('/marketing/influencers', createInfluencer);
router.post('/marketing/influencers/fetch-profile', fetchInfluencerProfile);
router.patch('/marketing/influencers/:id', updateInfluencer);
router.delete('/marketing/influencers/:id', deleteInfluencer);

router.get('/marketing/influencers/collabs', getCollabPipeline);
router.post('/marketing/influencers/collabs', createCollab);
router.patch('/marketing/influencers/collabs/:id', updateCollab);
router.post('/marketing/influencers/collabs/:id/payment', updateCollabPayment);
router.post('/marketing/influencers/collabs/:id/payments', addCollabPaymentInstallment);
router.delete('/marketing/influencers/collabs/:id/payments/:installmentId', deleteCollabPaymentInstallment);
router.post('/marketing/influencers/collabs/:id/metrics', updateCollabMetrics);
router.post('/marketing/influencers/collabs/:id/refresh-stats', refreshCollabStats);
router.post('/marketing/influencers/fetch-post-stats', fetchPostStats);
router.delete('/marketing/influencers/collabs/:id', deleteCollab);
router.get('/marketing/influencers/payments', getInfluencerPayments);
router.post('/marketing/influencers/generate-scripts', generateInfluencerScripts);

// Shopify Coupon Sales & Collab ROI Integration
router.get('/marketing/shopify/status', getShopifyStatus);
router.get('/marketing/shopify/test-connection', testShopifyConnectionHandler);
router.post('/marketing/shopify/sync-collab/:id', syncCollabShopifySales);
router.post('/marketing/shopify/sync-all', syncAllCollabsShopifySales);
router.get('/marketing/shopify/orders/:id', getCollabShopifyOrders);

router.post('/marketing/ai-calendar', generateAiCalendar);

// Statics, Ad Creatives, Paid Ads & Analytics
router.get('/marketing/statics', getStatics);
router.post('/marketing/statics', createStatic);
router.patch('/marketing/statics/:id', updateStatic);
router.get('/marketing/ad-connections', getAdConnections);
router.get('/marketing/ad-creatives', getAdCreatives);
router.post('/marketing/ad-creatives', createAdCreative);
router.patch('/marketing/ad-creatives/:id', updateAdCreative);
router.delete('/marketing/ad-creatives/:id', deleteAdCreative);
router.post('/marketing/ad-creatives/:id/launch', launchAdCreative);
router.get('/marketing/paid-ads', getPaidAds);
router.post('/marketing/paid-ads', createPaidAd);
router.post('/marketing/paid-ads/sync', syncPaidAdsController);
router.patch('/marketing/paid-ads/:id', updatePaidAd);
router.get('/marketing/ad-analytics', getAdAnalyticsSummary);

// Packaging Module
router.get('/packaging', getPackaging);
router.post('/packaging', createPackaging);
router.patch('/packaging/:id', updatePackaging);
router.delete('/packaging/:id', deletePackaging);

// B2B Sales & Orders Module
router.get('/b2b/leads', getB2BLeads);
router.post('/b2b/leads', createB2BLead);
router.patch('/b2b/leads/:id', updateB2BLead);
router.get('/b2b/orders', getB2BOrders);
router.post('/b2b/orders', createB2BOrder);
router.patch('/b2b/orders/:id', updateB2BOrder);

// Payments Command Center
router.get('/payments', getPayments);
router.post('/payments', createPayment);
router.patch('/payments/:id/pay', payPayment);

// Expense Claims Module
router.get('/expenses', getExpenses);
router.post('/expenses', createExpense);
router.patch('/expenses/:id', updateExpense);
router.delete('/expenses/:id', deleteExpense);

// NPD Module
router.get('/npd/products', getNpdProducts);
router.post('/npd/products', createNpdProduct);
router.patch('/npd/products/:id/stage', updateNpdStage);
router.post('/npd/products/:id/promote-sku', promoteNpdToSku);

// Planning Module
router.get('/planning/scenario', getPlanningScenario);
router.post('/planning/scenario', savePlanningScenario);
router.get('/planning/plans', getDemandPlans);
router.post('/planning/plans', saveDemandPlan);
router.delete('/planning/plans/:id', deleteDemandPlan);
router.post('/planning/plans/:id/accept', acceptDemandPlan);
router.post('/planning/plans/:id/reject', rejectDemandPlan);
router.post('/planning/ai-mix', getAIMixRecommendation);
router.post('/planning/push-production', pushProductionPlan);
router.post('/planning/push-cultivation', pushCultivationPlan);

// Finance / P&L Module
router.get('/finance/pnl', getPnlEntries);
router.get('/finance/pnl/:month', getPnlByMonth);
router.post('/finance/pnl/:month', updatePnlEntry);

// Company & Factory Profile + SMTP Settings
router.get('/settings/company', getCompanyProfile);
router.put('/settings/company', updateCompanyProfile);
router.put('/settings/smtp', updateSmtpProfile);
router.post('/settings/smtp/test', testSmtpProfile);
router.get('/settings/dispatch-channels', getCustomDispatchChannels);
router.post('/settings/dispatch-channels', upsertCustomDispatchChannel);
router.delete('/settings/dispatch-channels/:id', deleteCustomDispatchChannel);

// System & Database Administration
router.get('/system/db-status', async (req, res) => {
  try {
    const stats = await getDatabaseStats();
    return res.json(stats);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

router.post('/system/db-sync', async (req, res) => {
  try {
    await persistAllToDb();
    const stats = await getDatabaseStats();
    return res.json({ success: true, message: 'All collections successfully persisted to MongoDB', stats });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

router.post('/system/set-mode', async (req, res) => {
  try {
    const { mode } = req.body;
    if (mode === 'development' || mode === 'production') {
      process.env.NODE_ENV = mode;
      return res.json({ success: true, mode: process.env.NODE_ENV });
    }
    return res.status(400).json({ error: "Mode must be 'development' or 'production'" });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// Webhook and Auto-Deploy
router.use('/webhook', webhookRoutes);

export default router;
