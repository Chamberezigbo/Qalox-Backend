const express = require("express");
const upload = require("../../middleware/upload");


const {
  createAdmin,
  loginAdmin,
  forgotPassword,
  resetPassword,
  changePassword,
  getSchoolAdmins,
  updateAdmin,
  deleteAdmin,
  checkHealth,
  getMySchool,
  getSetupStatus,
  getSchoolAssessments,
  getOverview,
} = require("../../controller/admin/admin");

const { updateSchoolBranding } = require("../../controller/school/schoolController");
const classLadderController = require("../../controller/admin/ClassLadderController");
const promotionController = require("../../controller/admin/PromotionController");
const classSubmissionController = require("../../controller/admin/ClassSubmissionController");

const {
  getStudentDetails, createStudent,
  updateStudent, changeStudentClass, previewStudentDeletion, deleteStudent, withdrawStudent, restoreStudent,
  getSingleStudent, bulkCreateStudents,
} = require("../../controller/admin/StudentController");

const {
  uploadDocument,
  getImportStatus,
  updateRecord,
  confirmImport,
  downloadFailedRecords,
} = require("../../controller/admin/BulkImportController");

const uploadBulkImport = require("../../middleware/uploadBulkImport");
const uploadSchemeOfWork = require("../../middleware/uploadSchemeOfWork");
const {
  uploadSchemeOfWork: uploadSchemeOfWorkDocument,
  listSchemesOfWork,
  getSchemeOfWork,
  listTermsForSchemes,
  getSchemeOfWorkStats,
  deleteSchemeOfWork,
  getAiCredits,
} = require("../../controller/admin/SchemeOfWorkController");

const {
  upsertFeeStructure,
  getFeeStructures,
  getStudentFees,
  getDebtSummary,
  recordPayment,
  getReceipt,
  sendFeeReminders,
  getBanks,
  resolveBankAccount,
  createBankAccount,
  getBankAccounts,
  updateBankAccount,
  deleteBankAccount,
  listPendingPayments,
  approvePayment,
  rejectPayment,
  sendReceiptEmail,
} = require("../../controller/admin/FeeManagementController");

const {
  getSmsQuota,
  createBroadcast,
  getBroadcasts,
} = require("../../controller/admin/NoticeController");

const {
  getAvailablePlans,
  getMyBillingStatus,
  selectPlan,
  redeemCoupon,
  getCreditPacks,
  buyCredits,
  getPaymentStatus,
} = require("../../controller/admin/AdminBillingController");

const {
  getCampusAnalytics,
} = require("../../controller/admin/AnalyticsController");

const {
  getAvailablePermissions,
  createSubAdmin,
  getSubAdmins,
  updateSubAdmin,
  deleteSubAdmin,
} = require("../../controller/admin/SubAdminController");

const { PERMISSIONS } = require("../../util/permissions");
const classNamingController = require("../../controller/admin/ClassNamingController");
const attendanceOverviewController = require("../../controller/admin/AttendanceOverviewController");
const feeCollectionController = require("../../controller/admin/FeeCollectionController");
const feeSetupController = require("../../controller/admin/FeeSetupController");
const studentRosterController = require("../../controller/admin/StudentRosterController");
const staffRosterController = require("../../controller/admin/StaffRosterController");

const {
  createClass,
  getAllClasses,
  getClassStats,
  deleteClass,
  createClassGroup,
  getClassGroups,
  updateClass,
  updateClassGroup
} = require("../../controller/admin/ClassController");

const {
  createCampus,
  updateCampus,
  getCampuses,
  getUntaggedRecords,
  assignUntaggedRecords,
  updateCampusBranding,
} = require("../../controller/admin/campusController")

const {
  createStaff, updateStaff,
  getStaffDetails, assignTeacher,
  getAllStaff, deleteStaff,
  reassignTeacher, bulkCreateStaff,
  setStaffAssignments
} = require("../../controller/admin/StaffController")

const {
  createSubject,
  getAllSubjects,
  getSubjectStats,
  editSubject,
  deleteSubject
} = require("../../controller/admin/SubjectController");

const { AcademicTermController } = require("../../controller/admin/AcademicTerm");
const termController = new AcademicTermController();



const {
  GradingController
} = require("../../controller/admin/GradingController");

const { AssessmentController } = require("../../controller/admin/AssessmentController");

const assessmentController = new AssessmentController();

const { AdminParentController } = require("../../controller/admin/AdminParentController");
const adminParentController = new AdminParentController();

const examScheduleController = require("../../controller/admin/examSchedule");
const {
  examScheduleHeaderSchema,
  examScheduleHeaderUpdateSchema,
  replaceEntriesSchema,
  updateEntrySchema,
  autoGenerateSchema,
} = require("../../schemas/examScheduleSchema");

const validate = require("../../middleware/validator");

const {
  createAdminSchema,
  loginSchema,
  changePasswordSchema,
  updateAdminSchema,
  studentSchema,
  staffSchema,
  editStaffSchema,
  assignTeacherSchema,
  setStaffAssignmentsSchema,
  classSchema,
  classGroupSchema,
  updateRemarkSchemeSchema
} = require("../../schemas/adminSchemas");

const auth = require("../../middleware/authenticateSuperAdmin");
const notificationController = require("../../controller/NotificationController");
const pushController = require("../../controller/PushController");
const pushSchemas = require("../../schemas/pushSchemas");

const router = express.Router();

router.post("/create", validate(createAdminSchema), createAdmin);
router.post("/login", validate(loginSchema), loginAdmin);
router.post("/forgot-password", forgotPassword);
router.post("/reset-password", resetPassword);
// Any school-level admin, sub-admins included, changing their own password. It only
// ever touches the signed-in admin's own record, so no school or permission is needed.
router.patch("/change-password", auth.authenticateSchoolLevelAdmin, validate(changePasswordSchema), changePassword);

router.get("/school-admins", auth.authenticateSuperAdmin, auth.attachSchoolId, getSchoolAdmins);
router.put("/:id", validate(updateAdminSchema), auth.authenticateSuperAdmin, auth.attachSchoolId, updateAdmin);
router.delete("/:id", auth.authenticateSuperAdmin, auth.attachSchoolId, deleteAdmin);
router.get("/", checkHealth);

// My school info for any authenticated admin
router.get("/my-school", auth.authenticateAdmin, getMySchool);

// Deliberately only authenticateAdmin, matching /my-school above. Putting this
// behind permission or school-scope middleware would let a 403 masquerade as
// "this school has no campuses" — the exact confusion this endpoint exists to
// remove. It reports setup state, not campus or class data.
router.get("/setup-status", auth.authenticateAdmin, getSetupStatus);
// The school's own logo and stamp: the owner's only. A campus has its own (below).
router.patch(
  "/school/branding",
  auth.authenticateSuperAdmin,
  auth.attachSchoolId,
  upload.fields([{ name: "logoUrl", maxCount: 1 }, { name: "stampUrl", maxCount: 1 }]),
  updateSchoolBranding
);

// Notification bell — admin/sub-admin
router.get("/notifications", auth.authenticateSchoolLevelAdmin, notificationController.admin.list);
router.patch("/notifications/:id/read", auth.authenticateSchoolLevelAdmin, notificationController.admin.markRead);
router.patch("/notifications/read-all", auth.authenticateSchoolLevelAdmin, notificationController.admin.markAllRead);

// Pop-up alerts on this phone or computer (Web Push). Two path segments each, so the catch-all PUT/DELETE
// "/:id" above can never take them. Any school-level admin, sub-admins included, so no permission gate.
router.get("/push/config", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, pushController.admin.config);
router.post("/push/subscribe", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, validate(pushSchemas.subscribeSchema), pushController.admin.subscribe);
router.post("/push/unsubscribe", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, validate(pushSchemas.unsubscribeSchema), pushController.admin.unsubscribe);
router.post("/push/test", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, pushController.admin.test);

// Student routes — sub-admins need PERMISSIONS.STUDENTS_MANAGE; head admins always pass
router.get("/students", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, getStudentDetails);
// The totals above the list and the list as a spreadsheet: same gate as the list itself.
router.get("/students/stats", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, studentRosterController.getStudentStats);
router.get("/students/export", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, studentRosterController.exportStudents);
router.post("/student/create",
  upload.single("passport"),
  validate(studentSchema),
  auth.authenticateSchoolLevelAdmin,
  auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE),
  auth.attachSchoolId,
  createStudent
);
router.put("/student/:id",
  upload.single("passport"),
  auth.authenticateSchoolLevelAdmin,
  auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE),
  auth.attachSchoolId,
  updateStudent
);
router.get("/student/:id/delete-preview", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, previewStudentDeletion);
// Promotion: head admins only. It moves many students at once.
router.get("/promotion/policy", auth.authenticateSuperAdmin, auth.attachSchoolId, promotionController.getPolicy);
router.put("/promotion/policy", auth.authenticateSuperAdmin, auth.attachSchoolId, promotionController.savePolicy);
router.get("/promotion/overview", auth.authenticateSuperAdmin, auth.attachSchoolId, promotionController.overview);
router.get("/promotion/preview", auth.authenticateSuperAdmin, auth.attachSchoolId, promotionController.preview);
router.post("/promotion/apply", auth.authenticateSuperAdmin, auth.attachSchoolId, promotionController.apply);
router.get("/promotion/runs", auth.authenticateSuperAdmin, auth.attachSchoolId, promotionController.listRuns);
router.post("/promotion/runs/:id/undo", auth.authenticateSuperAdmin, auth.attachSchoolId, promotionController.undo);
router.get("/attendance/teachers", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, attendanceOverviewController.listTeachers);
router.get("/attendance/broadsheet", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, attendanceOverviewController.broadsheet);
router.get("/attendance/stats", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, attendanceOverviewController.stats);
const staffAttendanceController = require("../../controller/StaffAttendanceController");
router.get("/staff-attendance/board", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.board);
router.get("/staff-attendance/review", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.review);
router.post("/staff-attendance/review/:id/decide", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.decide);
router.post("/staff-attendance/manual", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.manual);
router.post("/staff-attendance/records/:id/remove", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.removeRecord);
router.get("/staff-attendance/report", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.report);
router.get("/staff-attendance/settings", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.settings);
router.put("/staff-attendance/settings", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.updateSettings);
router.get("/staff-attendance/locations", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.locations);
router.put("/staff-attendance/site", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.setSite);
router.get("/staff-attendance/qr", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.qr);
router.post("/staff-attendance/qr/regenerate", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.regenerate);
router.post("/staff-attendance/devices/:id/decide", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.decideDevice);
router.post("/staff-attendance/devices/reset/:staffId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.resetDevices);
router.get("/staff-attendance/events", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.events);
router.get("/staff-attendance/gate-screens", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.gateList);
router.post("/staff-attendance/gate-screens/pair", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.gatePair);
router.delete("/staff-attendance/gate-screens/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_ATTENDANCE_MANAGE), auth.attachSchoolId, staffAttendanceController.admin.gateRevoke);
router.get("/class-naming", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, classNamingController.list);
router.post("/class-naming/rename", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, classNamingController.rename);
router.post("/class-naming/add", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, classNamingController.addSystem);
router.get("/class-ladder", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, classLadderController.getClassLadder);
router.put("/class-ladder", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, classLadderController.saveClassLadder);
router.patch("/student/:id/withdraw", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, withdrawStudent);
router.patch("/student/:id/restore", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, restoreStudent);
router.delete("/student/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, deleteStudent);

router.patch("/student/change-class", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, changeStudentClass);
router.get("/student/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, getSingleStudent);
router.post("/students/bulk-upload", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, bulkCreateStudents);

// Bulk import (students + staff). No requirePermission() here: which permission
// applies depends on the entity being imported, which is only known from the
// request body (upload) or the stored job (everything else), so the controller
// gates each call itself. Auth still runs first — the controller needs req.user.
//
// Auth runs BEFORE multer on the upload route, so an unauthenticated caller
// cannot make the server buffer a 10MB file in memory before being rejected.
// Auth only reads the Authorization header, so it does not need the parsed body.
router.post("/bulk-import/upload", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, uploadBulkImport.single("file"), uploadDocument);
router.get("/bulk-import/:importId", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, getImportStatus);
router.get("/bulk-import/:importId/failures.csv", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, downloadFailedRecords);
router.patch("/bulk-import/:importId/records/:recordId", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, updateRecord);
router.post("/bulk-import/:importId/confirm", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, confirmImport);

// Sub-admin management routes — head admins only (super_admin/school_admin), not delegable via permissions
router.get("/permissions", auth.authenticateSuperAdmin, getAvailablePermissions);
router.post("/sub-admins/create", auth.authenticateSuperAdmin, auth.attachSchoolId, createSubAdmin);
router.get("/sub-admins", auth.authenticateSuperAdmin, auth.attachSchoolId, getSubAdmins);
router.patch("/sub-admins/:id", auth.authenticateSuperAdmin, auth.attachSchoolId, updateSubAdmin);
router.delete("/sub-admins/:id", auth.authenticateSuperAdmin, auth.attachSchoolId, deleteSubAdmin);

// Staff routes — sub-admins need PERMISSIONS.STAFF_MANAGE; head admins always pass
router.post("/staff/create", validate(staffSchema), auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, createStaff);
router.patch("/staff/:staffId", validate(editStaffSchema), auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, updateStaff);
// The totals above the list and the list as a spreadsheet: same gate as the list itself. They
// MUST stay above GET /staff/:staffId, which would otherwise take "stats" and "export" for a staff id.
router.get("/staff/stats", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, staffRosterController.getStaffStats);
router.get("/staff/export", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, staffRosterController.exportStaff);
router.get("/staff/:staffId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, getStaffDetails);
router.post('/staff/assign-teacher', validate(assignTeacherSchema), auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, assignTeacher);
router.get("/staff", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, getAllStaff);
router.delete("/staff/:staffId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, deleteStaff);
router.put("/staff/:staffId/assignments", validate(setStaffAssignmentsSchema), auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, setStaffAssignments);
router.patch("/staff/reassign-teacher/:assignmentId",auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, reassignTeacher);
router.post("/staff/bulk-upload", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STAFF_MANAGE), auth.attachSchoolId, bulkCreateStaff);

// Fee management routes — sub-admins need PERMISSIONS.FEES_MANAGE; head admins always pass
router.post("/fees/structure", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, upsertFeeStructure);
router.post("/fees/structure/preview", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, feeSetupController.preview);
router.delete("/fees/structure/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, feeSetupController.deleteStructure);
router.get("/fees/students-category", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, feeSetupController.listCategories);
router.put("/fees/students/:studentId/category", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, feeSetupController.setCategory);
router.get("/fees/structure", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, getFeeStructures);
router.get("/fees/students", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, getStudentFees);
router.get("/fees/debt-summary", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, getDebtSummary);
router.post("/fees/payments", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, recordPayment);
router.get("/fees/receipts/:studentFeeId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, getReceipt);
router.post("/fees/reminders/send-email", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, sendFeeReminders);
router.get("/fees/collection", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, feeCollectionController.getCollection);
router.put("/fees/collection", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, feeCollectionController.setCollection);
router.get("/fees/online-payments", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, feeCollectionController.listOnlinePayments);
router.get("/fees/banks", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, getBanks);
router.get("/fees/resolve-account", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, resolveBankAccount);
router.post("/fees/bank-accounts", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, createBankAccount);
router.get("/fees/bank-accounts", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, getBankAccounts);
router.patch("/fees/bank-accounts/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, updateBankAccount);
router.delete("/fees/bank-accounts/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, deleteBankAccount);
router.get("/fees/payments/pending", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, listPendingPayments);
router.post("/fees/payments/:id/approve", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, approvePayment);
router.post("/fees/payments/:id/reject", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, rejectPayment);
router.post("/fees/receipts/:studentFeeId/send-email", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.FEES_MANAGE), auth.attachSchoolId, sendReceiptEmail);

// Notices / SMS broadcast routes — sub-admins need PERMISSIONS.SMS_BROADCAST_SEND; head admins always pass
router.get("/sms/quota", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SMS_BROADCAST_SEND), auth.attachSchoolId, getSmsQuota);
router.post("/broadcasts", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SMS_BROADCAST_SEND), auth.attachSchoolId, createBroadcast);
router.get("/broadcasts", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SMS_BROADCAST_SEND), auth.attachSchoolId, getBroadcasts);

// Staff-student chats: read-only oversight (campus-scoped), plus the school's on/off switch for student chat
const chatController = require("../../controller/ChatController");
router.get("/chat/settings", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, chatController.admin.getSettings);
router.patch("/chat/settings", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, chatController.admin.setSettings);
router.get("/chat/conversations", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, chatController.admin.conversations);
router.get("/chat/conversations/:id/messages", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.STUDENTS_MANAGE), auth.attachSchoolId, chatController.admin.messages);

// Self-service billing — how a school pays or redeems a coupon, including
// while locked (see isLockAllowlisted in authenticateSuperAdmin.js), so no
// permission gate here beyond being a recognized school-level admin.
router.get("/billing/plans", auth.authenticateSchoolLevelAdmin, getAvailablePlans);
router.get("/billing/status", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, getMyBillingStatus);
router.post("/billing/select-plan", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, selectPlan);
router.post("/billing/redeem-coupon", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, redeemCoupon);
// AI credit packs: buying more credits mid-term. Head admins only, since it spends
// the school's money. Under /billing, so it stays reachable while the school is locked.
router.get("/billing/credit-packs", auth.authenticateSuperAdmin, auth.attachSchoolId, getCreditPacks);
router.post("/billing/buy-credits", auth.authenticateSuperAdmin, auth.attachSchoolId, buyCredits);
router.get("/billing/payments/:reference", auth.authenticateSuperAdmin, auth.attachSchoolId, getPaymentStatus);

// Analytics routes — sub-admins need PERMISSIONS.ANALYTICS_VIEW; head admins always pass
router.get("/analytics/campuses", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.ANALYTICS_VIEW), auth.attachSchoolId, getCampusAnalytics);

// Class routes — sub-admins need PERMISSIONS.CLASSES_MANAGE; head admins always pass
router.post("/classes/create", validate(classSchema), auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, createClass);
router.get("/classes", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, getAllClasses);
// The totals above the Classes page: same gate as the list itself. The only parameter route under
// /classes is a DELETE, so no GET route can take "stats" for a class id.
router.get("/classes/stats", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, getClassStats);
router.delete("/classes/:classId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, deleteClass);
router.post("/class-groups/create", validate(classGroupSchema), auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, createClassGroup);
router.get("/class-groups", auth.authenticateSchoolLevelAdmin, auth.requirePermission([PERMISSIONS.CLASSES_MANAGE, PERMISSIONS.STUDENTS_MANAGE]), auth.attachSchoolId, getClassGroups);
router.patch("/class/update/:classId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, updateClass);
router.patch("/class-group/update/:groupId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CLASSES_MANAGE), auth.attachSchoolId, updateClassGroup);

// Scheme of Work routes — sub-admins need PERMISSIONS.SCHEME_OF_WORK_MANAGE; head admins always pass.
// Accepts one PDF or up to 10 page photos per upload (see uploadSchemeOfWork).
router.post("/scheme-of-work", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SCHEME_OF_WORK_MANAGE), auth.attachSchoolId, uploadSchemeOfWork.array("files"), uploadSchemeOfWorkDocument);
router.get("/scheme-of-work", auth.authenticateSchoolLevelAdmin, auth.requirePermission([PERMISSIONS.SCHEME_OF_WORK_MANAGE, PERMISSIONS.CLASSES_MANAGE]), auth.attachSchoolId, listSchemesOfWork);
router.get("/scheme-of-work/terms", auth.authenticateSchoolLevelAdmin, auth.requirePermission([PERMISSIONS.SCHEME_OF_WORK_MANAGE, PERMISSIONS.CLASSES_MANAGE]), auth.attachSchoolId, listTermsForSchemes);
// How much of this term's scheme-of-work upload is done. MUST stay above GET /scheme-of-work/:id, which would otherwise take "stats" for a scheme's id.
router.get("/scheme-of-work/stats", auth.authenticateSchoolLevelAdmin, auth.requirePermission([PERMISSIONS.SCHEME_OF_WORK_MANAGE, PERMISSIONS.CLASSES_MANAGE]), auth.attachSchoolId, getSchemeOfWorkStats);
router.get("/scheme-of-work/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission([PERMISSIONS.SCHEME_OF_WORK_MANAGE, PERMISSIONS.CLASSES_MANAGE]), auth.attachSchoolId, getSchemeOfWork);
router.delete("/scheme-of-work/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SCHEME_OF_WORK_MANAGE), auth.attachSchoolId, deleteSchemeOfWork);

// AI credit meter — read-only, used by any screen that's about to spend credits.
router.get("/ai/credits", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, getAiCredits);

// Campus routes — sub-admins need PERMISSIONS.CAMPUSES_MANAGE; head admins always pass
router.post("/campus/create", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CAMPUSES_MANAGE), auth.attachSchoolId, createCampus);
router.patch("/campus/update/:campusId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CAMPUSES_MANAGE), auth.attachSchoolId, updateCampus);
router.get("/campuses", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CAMPUSES_MANAGE), auth.attachSchoolId, getCampuses);
// Records with no campus yet (created before the school had campuses): the owner tags them.
router.patch(
  "/campus/:campusId/branding",
  auth.authenticateSchoolLevelAdmin,
  auth.requirePermission(PERMISSIONS.CAMPUSES_MANAGE),
  auth.attachSchoolId,
  upload.fields([{ name: "logoUrl", maxCount: 1 }, { name: "stampUrl", maxCount: 1 }]),
  updateCampusBranding
);
router.get("/campus/untagged", auth.authenticateSuperAdmin, auth.attachSchoolId, getUntaggedRecords);
router.post("/campus/:campusId/assign-records", auth.authenticateSuperAdmin, auth.attachSchoolId, assignUntaggedRecords);

// Subject routes — sub-admins need PERMISSIONS.SUBJECTS_MANAGE; head admins always pass
router.post("/subject/create", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SUBJECTS_MANAGE), auth.attachSchoolId, createSubject);
router.get("/subjects", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SUBJECTS_MANAGE), auth.attachSchoolId, getAllSubjects);
// The gaps counted above the subject list: same gate as the list itself.
router.get("/subjects/stats", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SUBJECTS_MANAGE), auth.attachSchoolId, getSubjectStats);
router.put("/subject/:subjectId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SUBJECTS_MANAGE), auth.attachSchoolId, editSubject);
router.delete("/subject/:subjectId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SUBJECTS_MANAGE), auth.attachSchoolId, deleteSubject);


// List all CA for the authenticated admin’s school
// Optional filters: classId, subjectId, campusId, name; pagination: page, pageSize
router.get('/assessments', auth.authenticateAdmin, auth.attachSchoolId, getSchoolAssessments);

// CA Template routes — sub-admins need PERMISSIONS.CA_TEMPLATE_MANAGE; head admins always pass
router.get("/ca-template", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CA_TEMPLATE_MANAGE), auth.attachSchoolId, assessmentController.getCATemplates);

// Grading & remark-scheme routes: intentionally head-admin-only (no permission
// key exists for these — a school's grading scheme is a single source of truth
// used by both TeacherService.computeClassResults and AssessmentService, so it
// isn't delegable to sub-admins the way other modules are).
const gradingController = new GradingController();

router.post('/grading/create', auth.authenticateSuperAdmin, auth.attachSchoolId, gradingController.create);

router.put('/grading/:schemeId', auth.authenticateSuperAdmin, auth.attachSchoolId, gradingController.update);

router.get('/grading', auth.authenticateSuperAdmin, auth.attachSchoolId, gradingController.getSchemes);

router.post(
  "/grading/:schemeId/classes",
  auth.authenticateSuperAdmin,
  auth.attachSchoolId,
  gradingController.addApplicableClasses
);

router.delete(
  "/grading/:schemeId",
  auth.authenticateSuperAdmin,
  auth.attachSchoolId,
  gradingController.deleteScheme
);

// Remark scheme routes
router.post("/remark-scheme/create", auth.authenticateSuperAdmin, auth.attachSchoolId, assessmentController.createRemarkScheme);
router.post("/remark-scheme/:schemeId/rules", auth.authenticateSuperAdmin, auth.attachSchoolId, assessmentController.addRemarkRules);
router.get("/remark-scheme", auth.authenticateSuperAdmin, auth.attachSchoolId, assessmentController.getRemarkScheme);
// Replace or delete the school's remark scheme. These differ from /remark-scheme/create and
// /remark-scheme/:schemeId/rules by method (and by segments), so neither can catch the other.
router.put("/remark-scheme/:schemeId", auth.authenticateSuperAdmin, auth.attachSchoolId, validate(updateRemarkSchemeSchema), assessmentController.updateRemarkScheme);
router.delete("/remark-scheme/:schemeId", auth.authenticateSuperAdmin, auth.attachSchoolId, assessmentController.deleteRemarkScheme);

router.delete(
  "/grading/remark/:ruleId",
  auth.authenticateSuperAdmin,
  auth.attachSchoolId,
  gradingController.deleteRemark
);

// School-wide template (no classId — applies to all classes):
router.post("/ca-template", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.CA_TEMPLATE_MANAGE), auth.attachSchoolId, assessmentController.createCATemplate);
router.post("/class-subject/assign", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SUBJECTS_MANAGE), auth.attachSchoolId, assessmentController.assignSubjectsToClass);
router.get("/class-subject/:classId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SUBJECTS_MANAGE), auth.attachSchoolId, assessmentController.getClassSubjects);
router.delete("/class-subject/:classId/:subjectId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.SUBJECTS_MANAGE), auth.attachSchoolId, assessmentController.deleteSubjectFromClass);

// broadsheet + publishing — sub-admins need PERMISSIONS.RESULTS_GENERATE (the "Generate Result" page)
router.get("/broadsheet.pdf", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_GENERATE), auth.attachSchoolId, assessmentController.getAdminBroadsheetPdf);
router.get("/broadsheet", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_GENERATE), auth.attachSchoolId, assessmentController.getAdminBroadsheet);
router.post("/results/publish", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_GENERATE), auth.attachSchoolId, assessmentController.publishResults);

// Reviewing/managing already-computed results — sub-admins need PERMISSIONS.RESULTS_MANAGE (the "Manage Result" page)
router.get("/results", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, assessmentController.getResultsByStatus);
router.get("/results/submissions", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, assessmentController.getPendingSubmissions);
router.get("/results/rejected", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, assessmentController.getRejectedResults);
router.delete("/results/submissions/:submissionId/reject", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, assessmentController.rejectSubmission);
router.put("/results/rejected/:submissionId/restore", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, assessmentController.restoreRejectedSubmission);
router.delete("/results/published/:publishedResultId/unpublish", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, assessmentController.unpublishResults);

// Class results compiled by class teachers: read with RESULTS_MANAGE, approve/return with RESULTS_GENERATE (approving publishes)
router.get("/results/class-submissions", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, classSubmissionController.list);
router.get("/results/classes-without-teacher", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, classSubmissionController.classesWithoutTeacher);
// The totals above the Generate Result page. RESULTS_MANAGE only, like every other data source on that
// page (GET /results, /results/class-submissions, /results/classes-without-teacher): a generate-only
// sub-admin would otherwise see counts for lists they can never open, and a split-permission admin a
// different campus narrowing on the strip than on the tabs. No GET /results/:param route exists, so
// "stats" cannot be taken for an id; res/__tests__/stats-routes.test.ts walks the router to keep it that way.
router.get("/results/stats", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, classSubmissionController.stats);
router.get("/results/class-submissions/:id/report-cards.pdf", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, classSubmissionController.reportCardsPdf);
router.get("/results/class-submissions/:id/broadsheet.pdf", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, classSubmissionController.broadsheetPdf);
router.get("/results/class-submissions/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, classSubmissionController.get);
router.post("/results/class-submissions/:id/approve", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_GENERATE), auth.attachSchoolId, classSubmissionController.approve);
router.post("/results/class-submissions/:id/return", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_GENERATE), auth.attachSchoolId, classSubmissionController.returnToClassTeacher);

router.get("/results/principal-remarks", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, classSubmissionController.listPrincipalRemarks);
router.put("/results/remarks", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_GENERATE), auth.attachSchoolId, classSubmissionController.savePrincipalRemarks);

router.get("/result/student", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, assessmentController.getStudentResult);
router.get("/result/teacher", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, assessmentController.getTeacherResult);
router.get("/result/student/:studentId/pdf", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, assessmentController.getStudentCompleteResultPdf);
router.get("/result/student/:studentId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.RESULTS_MANAGE), auth.attachSchoolId, assessmentController.getStudentCompleteResult);

// Academic term / session / exam-schedule routes: intentionally head-admin-only
// (no permission key exists — these back the "Session Setup" and "Exams"
// sidebar items, which are hidden from sub-admins on the frontend for the
// same reason).
router.post("/term", auth.authenticateSuperAdmin, auth.attachSchoolId, termController.createTerm);
router.put("/term/:id", auth.authenticateSuperAdmin, auth.attachSchoolId, termController.updateTerm);
router.patch("/term/:id/activate", auth.authenticateSuperAdmin, auth.attachSchoolId, termController.activateTerm);
router.get("/terms", auth.authenticateSuperAdmin, auth.attachSchoolId, termController.getTerms);
router.get("/active-term", auth.authenticateSuperAdmin, auth.attachSchoolId, termController.getActiveTerm);

// Overview — every admin type's landing page after login, so it's open to any
// authenticated school-level admin (head or sub-admin) rather than gated behind
// a specific permission; the data itself is aggregate counts only (no financial
// or individually-identifying data), so there's nothing here to restrict.
router.get("/overview", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, getOverview);

router.post("/session", auth.authenticateSuperAdmin, auth.attachSchoolId, termController.createSession);
// Read-only, no sensitive data (session names only) — open to any school-level
// admin so a sub-admin with EXAMS_MANAGE can populate the exam-schedule
// wizard's session dropdown, matching the /overview precedent above.
router.get("/sessions", auth.authenticateSchoolLevelAdmin, auth.attachSchoolId, termController.getSessions);
router.patch("/exam/:examId/schedule", auth.authenticateSuperAdmin, auth.attachSchoolId, assessmentController.scheduleExam);

// Exam scheduling wizard — bulk-schedule exams across classes/subjects with
// a real date/time/duration, separate from the CA-template-driven Exam model
// above. See ExamScheduleService for the model split rationale.
router.post("/exam-schedules", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.EXAMS_MANAGE), auth.attachSchoolId, validate(examScheduleHeaderSchema), examScheduleController.createExamSchedule);
router.get("/exam-schedules", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.EXAMS_MANAGE), auth.attachSchoolId, examScheduleController.listExamSchedules);
router.get("/exam-schedules/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.EXAMS_MANAGE), auth.attachSchoolId, examScheduleController.getExamSchedule);
router.patch("/exam-schedules/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.EXAMS_MANAGE), auth.attachSchoolId, validate(examScheduleHeaderUpdateSchema), examScheduleController.updateExamSchedule);
router.delete("/exam-schedules/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.EXAMS_MANAGE), auth.attachSchoolId, examScheduleController.deleteExamSchedule);
router.post("/exam-schedules/:id/entries", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.EXAMS_MANAGE), auth.attachSchoolId, validate(replaceEntriesSchema), examScheduleController.replaceEntries);
router.patch("/exam-schedules/:id/entries/:entryId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.EXAMS_MANAGE), auth.attachSchoolId, validate(updateEntrySchema), examScheduleController.updateEntry);
router.delete("/exam-schedules/:id/entries/:entryId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.EXAMS_MANAGE), auth.attachSchoolId, examScheduleController.deleteEntry);
router.post("/exam-schedules/:id/auto-generate", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.EXAMS_MANAGE), auth.attachSchoolId, validate(autoGenerateSchema), examScheduleController.autoGenerate);
router.post("/exam-schedules/:id/publish", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.EXAMS_MANAGE), auth.attachSchoolId, examScheduleController.publishExamSchedule);
router.post("/exam-schedules/:id/unpublish", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.EXAMS_MANAGE), auth.attachSchoolId, examScheduleController.unpublishExamSchedule);

// Parent credentials — creates (or links an existing) real Parent account to
// a student, replacing what was previously a frontend-only mock.
router.post("/parents", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.create);
router.post("/parents/bulk", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.bulkCreate);
router.post("/parents/bulk-children/preview", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.bulkChildrenPreview);
router.post("/parents/bulk-children/commit", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.bulkChildrenCommit);
router.post("/parents/:id/link-override", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.linkChildOverride);
router.post("/parents/bulk-reset-password", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.bulkResetPasswords);
router.post("/parents/:id/mark-shared", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.markShared);
router.get("/parents", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.list);
router.patch("/parents/:id", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.update);
router.patch("/parents/:id/reset-password", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.resetPassword);
router.post("/parents/:id/children", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.linkChildren);
router.delete("/parents/:id/children/:studentId", auth.authenticateSchoolLevelAdmin, auth.requirePermission(PERMISSIONS.PARENTS_MANAGE), auth.attachSchoolId, adminParentController.unlinkChild);




module.exports = router;
