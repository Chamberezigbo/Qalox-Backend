const express = require("express");

const { ParentAuthController } = require("../controller/auth/ParentAuthController");
const { ParentController } = require("../controller/ParentController");
const { parentAuthMiddleware } = require("../middleware/parentMiddleware");
const pushController = require("../controller/PushController");
const pushSchemas = require("../schemas/pushSchemas");
const validate = require("../middleware/validator");

const router = express.Router();

const parentAuthController = new ParentAuthController();
const parentController = new ParentController();

router.post("/login", parentAuthController.login);
router.post("/link-child", parentAuthMiddleware, parentAuthController.linkChild);

router.get("/children", parentAuthMiddleware, parentController.getChildren);
router.get("/children/:studentId/results", parentAuthMiddleware, parentController.getChildResults);
router.get("/children/:studentId/report-card", parentAuthMiddleware, parentController.getChildReportCard);
router.get("/children/:studentId/report-card.pdf", parentAuthMiddleware, parentController.getChildReportCardPdf);
router.get("/children/:studentId/report-card/sessions", parentAuthMiddleware, parentController.getChildReportCardSessions);
router.get("/children/:studentId/attendance", parentAuthMiddleware, parentController.getChildAttendance);
router.get("/children/:studentId/fees", parentAuthMiddleware, parentController.getChildFees);
router.get("/children/:studentId/bank-accounts", parentAuthMiddleware, parentController.getBankAccounts);
router.post("/children/:studentId/fees/:studentFeeId/declare", parentAuthMiddleware, parentController.declarePayment);
router.get("/children/:studentId/fee-collection", parentAuthMiddleware, parentController.getFeeCollection);
router.post("/children/:studentId/fees/:studentFeeId/pay-online", parentAuthMiddleware, parentController.payOnline);
router.get("/fee-payments/:reference", parentAuthMiddleware, parentController.getFeePayment);
router.get("/children/:studentId/fees/:studentFeeId/receipt", parentAuthMiddleware, parentController.getReceipt);

router.get("/alerts", parentAuthMiddleware, parentController.getAlerts);
router.patch("/alerts/:alertId/read", parentAuthMiddleware, parentController.markAlertRead);

// Pop-up alerts on this phone or computer (Web Push)
router.get("/push/config", parentAuthMiddleware, pushController.parent.config);
router.post("/push/subscribe", parentAuthMiddleware, validate(pushSchemas.subscribeSchema), pushController.parent.subscribe);
router.post("/push/unsubscribe", parentAuthMiddleware, validate(pushSchemas.unsubscribeSchema), pushController.parent.unsubscribe);
router.post("/push/test", parentAuthMiddleware, pushController.parent.test);
router.patch("/change-password", parentAuthMiddleware, parentController.changePassword);

module.exports = router;
