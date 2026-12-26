const notificationService = require("../Services/NotificationService");
const logger = require("../config/logger");

/**
 * One shared read/write API for the UserNotification feed, mounted three
 * times (admin/teacher/student routes) because each role's auth middleware
 * exposes the caller's identity under a different req property:
 *   admin   -> req.user.id   (authenticateSchoolLevelAdmin)
 *   teacher -> req.staffId   (teacherAuthMiddleware)
 *   student -> req.studentId (studentAuthMiddleware)
 *
 * Every handler also refuses to run when it cannot find a real recipient id.
 * Prisma silently drops a filter whose value is undefined, so "the recipient
 * is nobody" would otherwise mean "every recipient": one person could read,
 * or mark as read, everybody's notifications.
 */

// The caller's id as a whole number above zero, or null when the request has none.
const recipientIdOf = (getRecipientId, req) => {
  let value;
  try {
    value = getRecipientId(req);
  } catch (err) {
    return null; // e.g. req.user is missing because a sign-in step was left off the route
  }
  if (typeof value === "string" && value.trim() !== "") value = Number(value);
  return Number.isInteger(value) && value > 0 ? value : null;
};

const forbidden = (res) => res.status(403).json({ success: false, message: "Forbidden" });

const buildHandlers = (recipientType, getRecipientId) => ({
  list: async (req, res, next) => {
    const recipientId = recipientIdOf(getRecipientId, req);
    if (recipientId === null) return forbidden(res);
    try {
      const page = Math.max(1, parseInt(req.query.page) || 1);
      const limit = Math.max(1, Math.min(50, parseInt(req.query.limit) || 20));
      const data = await notificationService.listNotifications({ recipientType, recipientId, page, limit });
      res.status(200).json({ success: true, data });
    } catch (err) {
      logger.error("[NOTIFICATIONS] Failed to list notifications", { recipientType, error: err.message });
      next(err);
    }
  },

  markRead: async (req, res, next) => {
    const recipientId = recipientIdOf(getRecipientId, req);
    if (recipientId === null) return forbidden(res);
    try {
      const notificationId = parseInt(req.params.id, 10);
      const found = await notificationService.markRead({ recipientType, recipientId, notificationId });
      if (!found) {
        return res.status(404).json({ success: false, message: "Notification not found" });
      }
      res.status(200).json({ success: true, message: "Marked as read" });
    } catch (err) {
      logger.error("[NOTIFICATIONS] Failed to mark read", { recipientType, error: err.message });
      next(err);
    }
  },

  markAllRead: async (req, res, next) => {
    const recipientId = recipientIdOf(getRecipientId, req);
    if (recipientId === null) return forbidden(res);
    try {
      await notificationService.markAllRead({ recipientType, recipientId });
      res.status(200).json({ success: true, message: "All marked as read" });
    } catch (err) {
      logger.error("[NOTIFICATIONS] Failed to mark all read", { recipientType, error: err.message });
      next(err);
    }
  },
});

module.exports = {
  admin: buildHandlers("admin", (req) => req.user.id),
  teacher: buildHandlers("teacher", (req) => req.staffId),
  student: buildHandlers("student", (req) => req.studentId),
};
