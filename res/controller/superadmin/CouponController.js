const prisma = require("../../util/prisma");
const logger = require("../../config/logger");

/**
 * POST /api/billing/coupons
 * Platform Super Admin creates a launch-campaign coupon: redeeming `code`
 * grants a school `freeDays` free access on `billingPlanId`.
 */
exports.createCoupon = async (req, res, next) => {
  try {
    const { code, billingPlanId, freeDays, maxRedemptions, expiresAt } = req.body;
    const adminId = req.admin?.id;

    if (!code || !billingPlanId) {
      return res.status(400).json({ success: false, message: "code and billingPlanId are required", code: "INVALID_REQUEST" });
    }

    const plan = await prisma.billingPlan.findUnique({ where: { id: billingPlanId } });
    if (!plan) {
      return res.status(404).json({ success: false, message: "Billing plan not found", code: "PLAN_NOT_FOUND" });
    }

    const coupon = await prisma.coupon.create({
      data: {
        code: String(code).trim().toUpperCase(),
        billingPlanId,
        freeDays: freeDays || 30,
        maxRedemptions: maxRedemptions === "" || maxRedemptions == null ? null : maxRedemptions,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        createdByAdminId: adminId,
      },
    });

    logger.info("[COUPON] Created", { couponId: coupon.id, code: coupon.code, billingPlanId, adminId });
    res.status(201).json({ success: true, message: "Coupon created", data: coupon });
  } catch (err) {
    if (err.code === "P2002") {
      return res.status(409).json({ success: false, message: "A coupon with this code already exists", code: "DUPLICATE_CODE" });
    }
    logger.error("[COUPON] Failed to create", { error: err.message });
    next(err);
  }
};

/**
 * GET /api/billing/coupons
 */
exports.getCoupons = async (req, res, next) => {
  try {
    const coupons = await prisma.coupon.findMany({
      include: { billingPlan: { select: { id: true, name: true } } },
      orderBy: { createdAt: "desc" },
    });
    res.status(200).json({ success: true, data: coupons });
  } catch (err) {
    logger.error("[COUPON] Failed to list", { error: err.message });
    next(err);
  }
};

/**
 * Checks the fields a Super Admin may change on an existing coupon. Only the
 * fields present in `body` are looked at and returned, so a PATCH can change
 * one thing (say, the free days) without touching the rest. Anything else in
 * the body (isActive, redemptionCount, ...) is ignored on purpose: the redeem
 * counter must only ever move when a school actually redeems.
 */
function parseCouponEdits(body) {
  const out = {};

  if (body.code !== undefined) {
    const code = String(body.code).trim().toUpperCase();
    if (!/^[A-Z0-9_-]{1,50}$/.test(code)) {
      return { error: "Coupon code can only use letters, numbers, - and _ (up to 50 characters)" };
    }
    out.code = code;
  }

  if (body.billingPlanId !== undefined) {
    const planId = Number(body.billingPlanId);
    if (!Number.isInteger(planId) || planId < 1) return { error: "Choose a valid plan" };
    out.billingPlanId = planId;
  }

  if (body.freeDays !== undefined) {
    const days = Number(body.freeDays);
    if (!Number.isInteger(days) || days < 1) return { error: "Free days must be a whole number, at least 1" };
    out.freeDays = days;
  }

  if (body.maxRedemptions !== undefined) {
    if (body.maxRedemptions === null || body.maxRedemptions === "") {
      out.maxRedemptions = null; // no limit
    } else {
      const max = Number(body.maxRedemptions);
      if (!Number.isInteger(max) || max < 1) {
        return { error: "Max redemptions must be a whole number, at least 1 (or empty for no limit)" };
      }
      out.maxRedemptions = max;
    }
  }

  if (body.expiresAt !== undefined) {
    if (body.expiresAt === null || body.expiresAt === "") {
      out.expiresAt = null; // never expires
    } else {
      const date = new Date(body.expiresAt);
      if (Number.isNaN(date.getTime())) return { error: "Expires on is not a valid date" };
      out.expiresAt = date;
    }
  }

  return { fields: out };
}

/**
 * PATCH /api/billing/coupons/:id
 * Edits a coupon's code, plan, free days, redemption limit or expiry.
 * Changes apply to FUTURE redemptions only: a school that already redeemed
 * keeps the free days it was given, because those live on its subscription.
 */
exports.updateCoupon = async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ success: false, message: "Invalid coupon id", code: "INVALID_REQUEST" });
    }

    const { error, fields } = parseCouponEdits(req.body ?? {});
    if (error) return res.status(400).json({ success: false, message: error, code: "INVALID_REQUEST" });
    if (Object.keys(fields).length === 0) {
      return res.status(400).json({ success: false, message: "Nothing to change", code: "INVALID_REQUEST" });
    }

    const existing = await prisma.coupon.findUnique({ where: { id }, select: { redemptionCount: true } });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Coupon not found", code: "COUPON_NOT_FOUND" });
    }

    // A limit below the number of schools that already redeemed makes no sense
    // (the same number would simply close the coupon), so refuse it as a slip.
    // The limit is at least 1, so this can only happen once 2+ schools redeemed.
    if (fields.maxRedemptions != null && fields.maxRedemptions < existing.redemptionCount) {
      const n = existing.redemptionCount;
      return res.status(400).json({
        success: false,
        message: `${n} schools have already redeemed this coupon, so the limit can't be lower than ${n}`,
        code: "LIMIT_BELOW_REDEEMED",
      });
    }

    if (fields.billingPlanId !== undefined) {
      const plan = await prisma.billingPlan.findUnique({ where: { id: fields.billingPlanId }, select: { id: true } });
      if (!plan) {
        return res.status(404).json({ success: false, message: "Billing plan not found", code: "PLAN_NOT_FOUND" });
      }
    }

    const coupon = await prisma.coupon.update({
      where: { id },
      data: fields,
      include: { billingPlan: { select: { id: true, name: true } } },
    });

    logger.info("[COUPON] Updated", { couponId: id, changed: Object.keys(fields), adminId: req.admin?.id });
    res.status(200).json({ success: true, message: "Coupon updated", data: coupon });
  } catch (err) {
    if (err.code === "P2002") {
      return res.status(409).json({ success: false, message: "A coupon with this code already exists", code: "DUPLICATE_CODE" });
    }
    if (err.code === "P2025") {
      return res.status(404).json({ success: false, message: "Coupon not found", code: "COUPON_NOT_FOUND" });
    }
    logger.error("[COUPON] Failed to update", { error: err.message });
    next(err);
  }
};

/**
 * PATCH /api/billing/coupons/:id/deactivate
 */
exports.deactivateCoupon = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const coupon = await prisma.coupon.update({ where: { id }, data: { isActive: false } });
    logger.info("[COUPON] Deactivated", { couponId: id });
    res.status(200).json({ success: true, message: "Coupon deactivated", data: coupon });
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ success: false, message: "Coupon not found", code: "COUPON_NOT_FOUND" });
    }
    logger.error("[COUPON] Failed to deactivate", { error: err.message });
    next(err);
  }
};

/**
 * DELETE /api/billing/coupons/:id
 * Permanently removes a coupon, including any CouponRedemption rows logged
 * against it (onDelete: Cascade on that relation — see schema.prisma). This
 * only erases the "code X was redeemed by school Y" record; it does NOT
 * revert the free trial days a school already received, since those live on
 * the school's Subscription, not on the coupon.
 */
exports.deleteCoupon = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);

    const coupon = await prisma.coupon.findUnique({ where: { id }, select: { redemptionCount: true } });
    if (!coupon) {
      return res.status(404).json({ success: false, message: "Coupon not found", code: "COUPON_NOT_FOUND" });
    }

    await prisma.couponRedemption.deleteMany({ where: { couponId: id } });
    await prisma.coupon.delete({ where: { id } });
    logger.info("[COUPON] Deleted", { couponId: id, redemptionsRemoved: coupon.redemptionCount });
    res.status(200).json({ success: true, message: "Coupon deleted", data: { deleted: true, couponId: id } });
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ success: false, message: "Coupon not found", code: "COUPON_NOT_FOUND" });
    }
    logger.error("[COUPON] Failed to delete", { error: err.message });
    next(err);
  }
};
