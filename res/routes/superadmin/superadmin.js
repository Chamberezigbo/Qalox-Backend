const express = require("express");
const {
  login,
  getProfile,
  generateToken,
  getTokens,
  register,
  updateProfile,
  changePassword,
  revokeToken,
  getDashboardStats,
  getSettings,
  updateSettings,
  getSchoolAdmins,
  suspendSchoolAdmin,
  resetSchoolAdminPassword,
  getMarketerStats,
  getLandingPageLeads,
  updateLandingPageLeadStatus,
} = require("../../controller/superadmin/SuperAdminController");
const {
  previewTokenDeletion,
  deleteTokenPermanently,
  previewAdminDeletion,
  deleteSchoolAdmin,
} = require("../../controller/superadmin/DeletionController");
const {
  initializePayment,
  getBillingStats,
  getSubscriptions,
  updateSubscription,
  createBillingPlan,
  updateBillingPlan,
  startTrial,
  getCreditPacks,
  createCreditPack,
  updateCreditPack,
  getSchoolCredits,
  grantSchoolCredits,
  deductSchoolCredits,
} = require("../../controller/superadmin/BillingController");
const {
  createCoupon,
  getCoupons,
  updateCoupon,
  deactivateCoupon,
  deleteCoupon,
} = require("../../controller/superadmin/CouponController");
const {
  getCommunications,
  sendCommunication,
  getCommunicationRecipients,
  retryCommunication,
  updateCommunication,
} = require("../../controller/superadmin/CommunicationsController");
const {
  getParentContacts,
  getParentContactPhoneNumbers,
} = require("../../controller/superadmin/ParentContactsController");
const {
  getSystemNotifications,
  sendSystemNotification,
  cancelSystemNotification,
} = require("../../controller/superadmin/NotificationsController");
const {
  getAnalyticsStats,
  getSchoolActivities,
  getLoginRecords,
  getFeatureUsage,
} = require("../../controller/superadmin/AnalyticsController");
const authenticateSuperAdminJWT = require("../../middleware/authenticateSuperAdminJWT");
const validate = require("../../middleware/validator");
const {
  loginSchema,
  generateTokenSchema,
  registerSchema,
  updateProfileSchema,
  changePasswordSchema,
  updateSettingsSchema,
} = require("../../schemas/superAdminSchemas");

const router = express.Router();

// NOTE: This router is mounted at "/api" (not "/api/super-admin") to match
// the exact bare paths the Super Admin Portal frontend calls
// (e.g. superAdminApi baseURL = "http://localhost:3000/api", calls POST "/login").

// ============================================
// PHASE 1 - CRITICAL ENDPOINTS
// ============================================

// Login - No authentication required (public)
router.post("/login", validate(loginSchema), login);

// Get authenticated admin's profile - Requires super_admin JWT
router.get("/profile", authenticateSuperAdminJWT, getProfile);

// Generate new registration token - Requires super_admin JWT
router.post("/generate", authenticateSuperAdminJWT, validate(generateTokenSchema), generateToken);

// List all registration tokens (paginated) - Requires super_admin JWT
router.get("/tokens", authenticateSuperAdminJWT, getTokens);

// Landing page lead follow-up queue - Requires super_admin JWT
router.get("/leads", authenticateSuperAdminJWT, getLandingPageLeads);
router.patch("/leads/:id/status", authenticateSuperAdminJWT, updateLandingPageLeadStatus);

// ============================================
// PHASE 2 - HIGH PRIORITY ENDPOINTS
// ============================================

// Register new admin with token - No authentication required (public)
router.post("/register", validate(registerSchema), register);

// Update authenticated admin's profile - Requires super_admin JWT
router.patch("/profile", authenticateSuperAdminJWT, validate(updateProfileSchema), updateProfile);

// Change password - Requires super_admin JWT
router.patch("/change-password", authenticateSuperAdminJWT, validate(changePasswordSchema), changePassword);

// Revoke registration token - Requires super_admin JWT
router.delete("/tokens/:id", authenticateSuperAdminJWT, revokeToken);

// Dashboard statistics - Requires super_admin JWT
router.get("/stats", authenticateSuperAdminJWT, getDashboardStats);

// ============================================
// PHASE 3 - MEDIUM PRIORITY ENDPOINTS
// ============================================

// Get platform settings - Requires super_admin JWT
router.get("/settings", authenticateSuperAdminJWT, getSettings);

// Update platform settings - Requires super_admin JWT
router.patch("/settings", authenticateSuperAdminJWT, validate(updateSettingsSchema), updateSettings);

// Marketer-specific commission overrides - Requires super_admin JWT
router.post("/settings/marketer-commissions", authenticateSuperAdminJWT, async (req, res, next) => {
  const { updateMarketerCommission } = require("../../controller/public/publicController");
  return updateMarketerCommission(req, res, next);
});

router.get("/settings/marketer-commissions/:marketerId", authenticateSuperAdminJWT, async (req, res, next) => {
  const { getMarketerCommission } = require("../../controller/public/publicController");
  return getMarketerCommission(req, res, next);
});

router.delete("/settings/marketer-commissions/:marketerId", authenticateSuperAdminJWT, async (req, res, next) => {
  const { deleteMarketerCommission } = require("../../controller/public/publicController");
  return deleteMarketerCommission(req, res, next);
});

// View a marketer's commission rates (what they see + breakdown) - Super Admin only
router.get("/settings/marketer-commissions/:marketerId/rates", authenticateSuperAdminJWT, async (req, res, next) => {
  const { getMarketerCommissionRates } = require("../../controller/public/publicController");
  // Temporarily set marketer id for the handler to read
  const marketerId = req.params.marketerId;
  req.user = req.user || {};
  req.user.id = Number(marketerId);
  return getMarketerCommissionRates(req, res, next);
});

// ============================================
// PHASE 4 - SCHOOL ADMIN MANAGEMENT
// ============================================

// List school admins (paginated, search/status filter) - Requires super_admin JWT
router.get("/admins", authenticateSuperAdminJWT, getSchoolAdmins);

// Suspend/reactivate a school admin - Requires super_admin JWT
router.patch("/admins/:id/suspend", authenticateSuperAdminJWT, suspendSchoolAdmin);

// Reset a school admin's password - Requires super_admin JWT
router.post("/admins/:id/reset", authenticateSuperAdminJWT, resetSchoolAdminPassword);

// ============================================
// PERMANENT DELETES (tokens, school admins)
// ============================================
// The existing DELETE /tokens/:id above only revokes, and the Super Admin portal
// relies on that, so permanent deletion has its own path.
router.get("/tokens/:id/delete-preview", authenticateSuperAdminJWT, previewTokenDeletion);
router.delete("/tokens/:id/permanent", authenticateSuperAdminJWT, deleteTokenPermanently);
router.get("/admins/:id/delete-preview", authenticateSuperAdminJWT, previewAdminDeletion);
router.delete("/admins/:id", authenticateSuperAdminJWT, deleteSchoolAdmin);

// ============================================
// PHASE 4 - MARKETER PLATFORM STATS
// ============================================

// Get platform-wide marketer statistics - Requires super_admin JWT
router.get("/marketers/stats", authenticateSuperAdminJWT, getMarketerStats);

// ============================================
// BILLING (Flutterwave)
// ============================================

// Initialize a school's subscription payment (bank transfer) - Requires super_admin JWT
router.post("/billing/initialize-payment", authenticateSuperAdminJWT, initializePayment);

router.get("/billing/stats", authenticateSuperAdminJWT, getBillingStats);
router.get("/billing/subscriptions", authenticateSuperAdminJWT, getSubscriptions);
router.patch("/billing/subscriptions/:id", authenticateSuperAdminJWT, updateSubscription);
router.post("/billing/plans", authenticateSuperAdminJWT, createBillingPlan);
router.patch("/billing/plans/:id", authenticateSuperAdminJWT, updateBillingPlan);
router.post("/billing/schools/:schoolId/start-trial", authenticateSuperAdminJWT, startTrial);
// AI credit packs
router.get("/billing/credit-packs", authenticateSuperAdminJWT, getCreditPacks);
router.post("/billing/credit-packs", authenticateSuperAdminJWT, createCreditPack);
router.patch("/billing/credit-packs/:id", authenticateSuperAdminJWT, updateCreditPack);
router.get("/billing/schools/:schoolId/credits", authenticateSuperAdminJWT, getSchoolCredits);
router.post("/billing/schools/:schoolId/grant-credits", authenticateSuperAdminJWT, grantSchoolCredits);
router.post("/billing/schools/:schoolId/deduct-credits", authenticateSuperAdminJWT, deductSchoolCredits);
router.post("/billing/coupons", authenticateSuperAdminJWT, createCoupon);
router.get("/billing/coupons", authenticateSuperAdminJWT, getCoupons);
router.patch("/billing/coupons/:id", authenticateSuperAdminJWT, updateCoupon);
router.patch("/billing/coupons/:id/deactivate", authenticateSuperAdminJWT, deactivateCoupon);
router.delete("/billing/coupons/:id", authenticateSuperAdminJWT, deleteCoupon);

// ============================================
// COMMUNICATIONS
// ============================================
router.get("/communications", authenticateSuperAdminJWT, getCommunications);
router.get("/communications/recipients", authenticateSuperAdminJWT, getCommunicationRecipients);
router.post("/communications", authenticateSuperAdminJWT, sendCommunication);
router.post("/communications/:id/retry", authenticateSuperAdminJWT, retryCommunication);
router.patch("/communications/:id", authenticateSuperAdminJWT, updateCommunication);

// ============================================
// PARENT CONTACTS (cross-school outreach directory)
// ============================================
router.get("/parent-contacts", authenticateSuperAdminJWT, getParentContacts);
router.get("/parent-contacts/phone-numbers", authenticateSuperAdminJWT, getParentContactPhoneNumbers);

// ============================================
// SYSTEM NOTIFICATIONS
// ============================================
router.get("/notifications", authenticateSuperAdminJWT, getSystemNotifications);
router.post("/notifications", authenticateSuperAdminJWT, sendSystemNotification);
router.delete("/notifications/:id", authenticateSuperAdminJWT, cancelSystemNotification);

// ============================================
// ANALYTICS
// ============================================
router.get("/analytics/stats", authenticateSuperAdminJWT, getAnalyticsStats);
router.get("/analytics/schools", authenticateSuperAdminJWT, getSchoolActivities);
router.get("/analytics/logins", authenticateSuperAdminJWT, getLoginRecords);
router.get("/analytics/features", authenticateSuperAdminJWT, getFeatureUsage);

module.exports = router;
