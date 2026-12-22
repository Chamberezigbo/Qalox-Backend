const prisma = require("../../util/prisma");
const logger = require("../../config/logger");
const emailService = require("../../Services/EmailService");
const { sendSms } = require("../../Services/BulkSmsService");
const { toInternationalFormat } = require("../../util/phoneFormat");

// Same meaning as in SuperAdminController: the school's owning admins, not
// permission-scoped sub-admins or marketers.
const HEAD_ADMIN_ROLES = ["school_admin", "super_admin"];

// Platform broadcasts speak as the brand, not as any one school, and the
// BulkSMSNigeria sender-id limit is 11 characters.
const PLATFORM_SMS_SENDER = "Qalox";
// BulkSMSNigeria's default route is promotional and rejects anything it reads
// as a transactional or one-to-one message (error BSNG-2013). Messages from
// the platform to a school are that kind, so they ask for the corporate route.
const PLATFORM_SMS_GATEWAY = "direct-corporate";
// Only messages nobody has received yet. "sent" and "partial" rows are a
// record of what recipients actually got, so their text must stay as it was.
const EDITABLE_STATUSES = ["pending", "failed"];

// One deliverable phone per school: the school's own contact number first,
// its head admin's as fallback — deduped, because sister schools can share
// a proprietor's phone and nobody wants the same text twice.
const smsRecipientsOf = (schools) => {
  const phones = schools
    .map((s) => toInternationalFormat(s.phoneNumber || s.admins?.[0]?.phone))
    .filter(Boolean);
  return [...new Set(phones)];
};

const normalizeRecipientTarget = (value) => (typeof value === "string" ? value.trim() : "");

// The audience name for a hand-picked list of schools; the ids themselves
// travel (and are stored) separately, in targetSchoolIds.
const SPECIFIC_SCHOOLS = "specific_schools";

// School ids arrive in three shapes — a JSON body array, the JSON text stored
// on the row, or "5,43,47" in a query string. All become unique positive ints.
const parseSchoolIds = (value) => {
  if (value == null || value === "") return [];
  let list = value;
  if (typeof value === "string") {
    try {
      list = JSON.parse(value);
    } catch {
      list = value.split(",");
    }
  }
  if (!Array.isArray(list)) list = [list];
  return [...new Set(list.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
};

const resolveRecipientTargetFilter = (recipientTarget, regionFilter, schoolIds) => {
  const target = normalizeRecipientTarget(recipientTarget);
  if (!target) {
    throw new Error("recipientTarget is required");
  }

  if (target === SPECIFIC_SCHOOLS) {
    const ids = parseSchoolIds(schoolIds);
    if (ids.length === 0) {
      throw new Error("Select at least one school for a specific_schools audience");
    }
    // No suspension filter: the admin ticked these schools by hand, possibly
    // from the "suspended" audience, so each one must stay reachable.
    return { id: { in: ids } };
  }

  if (["all", "active"].includes(target)) {
    return { isSuspended: false };
  }

  if (target === "suspended") {
    return { isSuspended: true };
  }

  if (target === "trial") {
    return {
      OR: [
        { billingPlan: { name: { contains: "trial" } } },
        { subscriptions: { some: { status: "trialing" } } },
      ],
    };
  }

  if (["premium", "enterprise", "basic", "standard", "lite"].includes(target)) {
    // No `mode: "insensitive"` here: Prisma's MySQL connector rejects it, and
    // MySQL's default collation is case-insensitive anyway.
    return {
      billingPlan: { name: { contains: target } },
    };
  }

  if (target === "past_due") {
    return {
      subscriptions: { some: { status: "past_due" } },
    };
  }

  if (target === "region") {
    const region = normalizeRecipientTarget(regionFilter);
    if (!region) {
      return { isSuspended: false };
    }

    // School has no city/state columns — only the free-text address and name
    // can carry a region. Referencing nonexistent fields makes Prisma throw.
    return {
      isSuspended: false,
      OR: [
        { address: { contains: region } },
        { name: { contains: region } },
      ],
    };
  }

  if (target.startsWith("school:")) {
    const schoolId = Number(target.split(":")[1]);
    if (Number.isInteger(schoolId) && schoolId > 0) {
      return { id: schoolId, isSuspended: false };
    }
  }

  throw new Error(`Unsupported recipientTarget: ${recipientTarget}`);
};

const getSchoolsForRecipientTarget = async (recipientTarget, regionFilter, schoolIds) => {
  const where = resolveRecipientTargetFilter(recipientTarget, regionFilter, schoolIds);

  return prisma.school.findMany({
    where,
    orderBy: { name: "asc" },
    select: {
      id: true,
      email: true,
      name: true,
      isSuspended: true,
      phoneNumber: true,
      admins: {
        where: { role: { in: HEAD_ADMIN_ROLES } },
        select: { phone: true },
        orderBy: { id: "asc" }, // take:1 with no ordering picks arbitrarily
        take: 1,
      },
    },
  });
};

// Resolve the concrete inboxes/phones behind a recipientTarget. "marketer:N"
// names one admin account; every other target resolves to a set of schools.
const resolveDispatchRecipients = async (recipientTarget, regionFilter, schoolIds) => {
  const target = normalizeRecipientTarget(recipientTarget);

  if (target.startsWith("marketer:")) {
    const marketerId = Number(target.split(":")[1]);
    const marketer =
      Number.isInteger(marketerId) && marketerId > 0
        ? await prisma.admin.findUnique({
            where: { id: marketerId },
            select: { email: true, phone: true, role: true },
          })
        : null;
    if (!marketer || marketer.role !== "marketer") {
      throw new Error(`Unsupported recipientTarget: ${recipientTarget}`);
    }
    return {
      emailRecipients: marketer.email ? [marketer.email] : [],
      smsRecipients: [toInternationalFormat(marketer.phone)].filter(Boolean),
      schools: [],
    };
  }

  const schools = await getSchoolsForRecipientTarget(target, regionFilter, schoolIds);
  return {
    emailRecipients: schools.map((s) => s.email).filter(Boolean),
    smsRecipients: smsRecipientsOf(schools),
    schools,
  };
};

// What the compose screen needs to list one school of an audience: who it is
// and which channels can actually reach it. Phone numbers stay on the server.
const audienceEntry = (s) => ({
  id: s.id,
  name: s.name,
  email: s.email || null,
  hasPhone: Boolean(toInternationalFormat(s.phoneNumber || s.admins?.[0]?.phone)),
  isSuspended: s.isSuspended,
});

// One dispatch path for both the first send and a retry, so the two can never
// drift apart in how they resolve recipients or report failure.
const dispatchCommunication = async ({ type, subject, message, recipientTarget, regionFilter, schoolIds }) => {
  const { emailRecipients, smsRecipients } = await resolveDispatchRecipients(recipientTarget, regionFilter, schoolIds);
  const recipientCount = type === "email" ? emailRecipients.length : smsRecipients.length;

  let status = "pending";
  let sentAt = null;
  let dispatchResult = null;
  let dispatchError = null;

  if (type === "email") {
    if (emailRecipients.length === 0) {
      status = "failed";
      dispatchError = "No reachable recipients — the target may have been deleted, or none has an email address on file.";
    } else {
      try {
        dispatchResult = await emailService.sendBulkEmail({
          recipients: emailRecipients,
          subject: subject || "Message from Qalox",
          html: `<p>${message.replace(/\n/g, "<br/>")}</p>`,
        });
        status = dispatchResult.sent > 0 ? "sent" : "failed";
        sentAt = dispatchResult.sent > 0 ? new Date() : null;
      } catch (dispatchErr) {
        logger.error("[COMMUNICATIONS] Email dispatch failed", { error: dispatchErr.message });
        status = "failed";
        dispatchError = dispatchErr.message;
      }
    }
  } else {
    if (smsRecipients.length === 0) {
      status = "failed";
      dispatchError = "No reachable recipients — the target may have been deleted, or none has a phone number on file.";
    } else {
      try {
        dispatchResult = await sendSms({
          recipients: smsRecipients,
          message,
          sender: PLATFORM_SMS_SENDER,
          gateway: PLATFORM_SMS_GATEWAY,
        });
        if (dispatchResult.success && dispatchResult.totalSent > 0) {
          status = dispatchResult.totalSent < smsRecipients.length ? "partial" : "sent";
          sentAt = new Date();
        } else {
          status = "failed";
          dispatchError = dispatchResult.message || null;
        }
      } catch (dispatchErr) {
        // A missing API token lands here too — surface the reason instead of
        // leaving the row "pending" as if something were still coming.
        logger.error("[COMMUNICATIONS] SMS dispatch failed", { error: dispatchErr.message });
        status = "failed";
        dispatchError = dispatchErr.message;
      }
    }
  }

  return { recipientCount, status, sentAt, dispatchResult, dispatchError };
};

// When the provider can't use the requested route it may send on another one
// and say so in `route_notice`. That changes what was delivered and at what
// price, so the admin is shown it rather than a bare "sent".
const routeNoticeOf = (dispatchResult) => {
  const raw = dispatchResult?.raw;
  const notice = raw?.data?.route_notice ?? raw?.route_notice;
  return typeof notice === "string" && notice.trim() ? notice.trim() : null;
};

const outcomeMessage = (type, { status, recipientCount, dispatchResult, dispatchError }) => {
  if (type === "sms") {
    if (status === "failed") {
      return `SMS dispatch failed${dispatchError ? `: ${dispatchError}` : "."}`;
    }
    const notice = routeNoticeOf(dispatchResult);
    return `SMS sent to ${dispatchResult.totalSent} of ${recipientCount} recipient${recipientCount === 1 ? "" : "s"}.${notice ? ` Provider note: ${notice}` : ""}`;
  }
  return status === "sent"
    ? `Email sent to ${dispatchResult.sent} of ${recipientCount} recipients${dispatchResult.failed > 0 ? ` (${dispatchResult.failed} failed)` : ""}.`
    : `Email dispatch failed${dispatchError ? `: ${dispatchError}` : "."}`;
};

const serialiseCommunication = (c) => ({
  id: c.id,
  type: c.type,
  subject: c.subject,
  message: c.message,
  recipientCount: c.recipientCount,
  recipientTarget: c.recipientTarget,
  // The hand-picked schools, when the audience is specific_schools; else null.
  targetSchoolIds: c.recipientTarget === SPECIFIC_SCHOOLS ? parseSchoolIds(c.targetSchoolIds) : null,
  sentAt: c.sentAt,
  status: c.status,
});

/**
 * GET /api/communications
 */
exports.getCommunications = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit) || 20));
    const type = req.query.type;
    const status = req.query.status;

    const where = {};
    if (type && ["email", "sms"].includes(type)) {
      where.type = type;
    }
    if (status && ["pending", "sent", "failed", "partial"].includes(status)) {
      where.status = status;
    }

    const [rows, total] = await Promise.all([
      prisma.platformCommunication.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.platformCommunication.count({ where }),
    ]);

    const data = rows.map(serialiseCommunication);

    res.json({ success: true, data: { data, total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (err) {
    logger.error("[COMMUNICATIONS] Failed to fetch communications", { error: err.message });
    next(err);
  }
};

/**
 * GET /api/communications/recipients
 * Who an audience resolves to right now: the reachable count for the chosen
 * channel, plus the schools themselves so the compose screen can list them
 * and let the admin untick some before sending.
 */
exports.getCommunicationRecipients = async (req, res, next) => {
  try {
    const { recipientTarget, regionFilter, targetSchoolIds, type = "email" } = req.query;

    if (!recipientTarget) {
      return res.status(400).json({ success: false, message: "recipientTarget is required" });
    }

    if (type && !["email", "sms"].includes(type)) {
      return res.status(400).json({ success: false, message: "type must be 'email' or 'sms'" });
    }

    // Count only reachable recipients, so the compose screen's figure matches
    // what a send can actually deliver to.
    const { emailRecipients, smsRecipients, schools } = await resolveDispatchRecipients(
      recipientTarget,
      regionFilter,
      targetSchoolIds
    );
    const count = type === "email" ? emailRecipients.length : smsRecipients.length;

    res.json({
      success: true,
      data: {
        count,
        recipientTarget,
        regionFilter: regionFilter || null,
        type,
        schools: schools.map(audienceEntry),
      },
    });
  } catch (err) {
    logger.error("[COMMUNICATIONS] Failed to resolve recipients", { error: err.message });
    res.status(400).json({ success: false, message: err.message || "Unable to resolve recipient target" });
  }
};

/**
 * POST /api/communications
 *
 * Resolves real recipients (schools/admins) and records a real communication
 * row. "email" dispatches via Resend; "sms" via BulkSMSNigeria directly —
 * platform broadcasts spend the platform's own wallet, so no school's
 * per-term SMS quota is touched (that accounting lives in the school-scoped
 * senders, not in BulkSmsService).
 */
exports.sendCommunication = async (req, res, next) => {
  try {
    const adminId = req.admin?.id;
    const { type, subject, message, recipientTarget, regionFilter } = req.body;

    if (!type || !message || !recipientTarget) {
      return res.status(400).json({ success: false, message: "type, message and recipientTarget are required" });
    }
    if (!["email", "sms"].includes(type)) {
      return res.status(400).json({ success: false, message: "type must be 'email' or 'sms'" });
    }

    // A hand-picked audience: the ids are stored on the row so a later retry
    // reaches exactly the schools that were ticked, not the whole audience.
    const isSpecificSchools = normalizeRecipientTarget(recipientTarget) === SPECIFIC_SCHOOLS;
    const schoolIds = isSpecificSchools ? parseSchoolIds(req.body.targetSchoolIds) : [];
    if (isSpecificSchools && schoolIds.length === 0) {
      return res.status(400).json({ success: false, message: "Select at least one school to send to." });
    }

    const outcome = await dispatchCommunication({ type, subject, message, recipientTarget, regionFilter, schoolIds });

    const communication = await prisma.platformCommunication.create({
      data: {
        type,
        subject: subject || null,
        message,
        recipientTarget,
        targetSchoolIds: isSpecificSchools ? JSON.stringify(schoolIds) : null,
        recipientCount: outcome.recipientCount,
        status: outcome.status,
        sentAt: outcome.sentAt,
        createdByAdminId: adminId,
      },
    });

    logger.info("[COMMUNICATIONS] Communication processed", {
      id: communication.id, type, status: outcome.status, recipientCount: outcome.recipientCount, regionFilter, dispatchResult: outcome.dispatchResult,
    });

    res.status(201).json({
      success: true,
      message: outcomeMessage(type, outcome),
      data: serialiseCommunication(communication),
    });
  } catch (err) {
    logger.error("[COMMUNICATIONS] Failed to send communication", { error: err.message });
    next(err);
  }
};

/**
 * PATCH /api/communications/:id
 * Edits a message that has not reached anyone yet (pending or failed): its
 * channel, subject, text and audience. Nothing is dispatched here — the row
 * goes back to "pending" and is sent by the retry endpoint. Fields left out of
 * the body keep their stored value.
 */
exports.updateCommunication = async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ success: false, message: "Invalid communication id" });
    }

    const comm = await prisma.platformCommunication.findUnique({ where: { id } });
    if (!comm) {
      return res.status(404).json({ success: false, message: "Communication not found" });
    }
    if (!EDITABLE_STATUSES.includes(comm.status)) {
      return res.status(409).json({
        success: false,
        message: "This message has already been delivered, so it can no longer be edited. Compose a new one instead.",
      });
    }

    const body = req.body || {};
    const type = body.type !== undefined ? body.type : comm.type;
    const message = body.message !== undefined ? String(body.message).trim() : comm.message;
    const recipientTarget =
      body.recipientTarget !== undefined ? normalizeRecipientTarget(body.recipientTarget) : comm.recipientTarget;
    // SMS has no subject line, so switching a row to SMS clears it.
    const subject =
      type === "email"
        ? (body.subject !== undefined ? String(body.subject || "").trim() : comm.subject) || null
        : null;

    if (!["email", "sms"].includes(type)) {
      return res.status(400).json({ success: false, message: "type must be 'email' or 'sms'" });
    }
    if (!message) {
      return res.status(400).json({ success: false, message: "message cannot be empty" });
    }
    if (!recipientTarget) {
      return res.status(400).json({ success: false, message: "recipientTarget is required" });
    }
    if (recipientTarget === "region") {
      return res.status(400).json({
        success: false,
        message: "A region audience cannot be saved on an existing message — the chosen region is not stored. Pick another audience, or compose a new region message.",
      });
    }

    // A hand-picked list: take the new one if the body sends it, else keep the
    // stored one. Any other audience has no list, so the column is cleared.
    const isSpecificSchools = recipientTarget === SPECIFIC_SCHOOLS;
    const schoolIds = isSpecificSchools
      ? parseSchoolIds(body.targetSchoolIds !== undefined ? body.targetSchoolIds : comm.targetSchoolIds)
      : [];
    if (isSpecificSchools && schoolIds.length === 0) {
      return res.status(400).json({ success: false, message: "Select at least one school to send to." });
    }

    // Resolving the audience both validates the target and refreshes the
    // recipient count shown in the history table.
    let recipients;
    try {
      recipients = await resolveDispatchRecipients(recipientTarget, undefined, schoolIds);
    } catch (targetErr) {
      return res.status(400).json({ success: false, message: targetErr.message || "Unable to resolve recipient target" });
    }

    const updated = await prisma.platformCommunication.update({
      where: { id },
      data: {
        type,
        subject,
        message,
        recipientTarget,
        targetSchoolIds: isSpecificSchools ? JSON.stringify(schoolIds) : null,
        recipientCount: type === "email" ? recipients.emailRecipients.length : recipients.smsRecipients.length,
        // An edited message is a fresh, unsent one — the old failure no longer describes it.
        status: "pending",
      },
    });

    logger.info("[COMMUNICATIONS] Communication edited", { id, type, recipientTarget });

    res.json({
      success: true,
      message: "Message updated. Use Retry to send it.",
      data: serialiseCommunication(updated),
    });
  } catch (err) {
    logger.error("[COMMUNICATIONS] Failed to update communication", { error: err.message });
    next(err);
  }
};

/**
 * POST /api/communications/:id/retry
 * Re-runs a pending/failed/partial communication against its stored audience
 * and updates the SAME row — history shows what finally happened, not a
 * trail of duplicates. Two refusals: an already-sent message (a retry would
 * message everyone twice; compose a new one instead), and a region broadcast
 * (the region text is not stored with the record, so a faithful retry is
 * impossible — without this check it would quietly go to EVERY active school).
 */
exports.retryCommunication = async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ success: false, message: "Invalid communication id" });
    }

    const comm = await prisma.platformCommunication.findUnique({ where: { id } });
    if (!comm) {
      return res.status(404).json({ success: false, message: "Communication not found" });
    }
    if (comm.status === "sent") {
      return res.status(409).json({
        success: false,
        message: "This message was already delivered. Compose a new one instead of re-sending it.",
      });
    }
    if (normalizeRecipientTarget(comm.recipientTarget) === "region") {
      return res.status(409).json({
        success: false,
        message: "Region broadcasts cannot be retried — the region filter is not stored with the record. Compose a new region message instead.",
      });
    }

    const outcome = await dispatchCommunication({
      type: comm.type,
      subject: comm.subject,
      message: comm.message,
      recipientTarget: comm.recipientTarget,
      schoolIds: parseSchoolIds(comm.targetSchoolIds),
    });

    const updated = await prisma.platformCommunication.update({
      where: { id },
      data: {
        status: outcome.status,
        // A failed retry keeps the original sentAt (if any) rather than nulling history.
        sentAt: outcome.sentAt ?? comm.sentAt,
        recipientCount: outcome.recipientCount,
      },
    });

    logger.info("[COMMUNICATIONS] Communication retried", {
      id, type: comm.type, status: outcome.status, recipientCount: outcome.recipientCount,
    });

    res.json({
      success: outcome.status !== "failed",
      message: outcomeMessage(comm.type, outcome),
      data: serialiseCommunication(updated),
    });
  } catch (err) {
    logger.error("[COMMUNICATIONS] Failed to retry communication", { error: err.message });
    next(err);
  }
};

module.exports = {
  ...module.exports,
  resolveRecipientTargetFilter,
};
