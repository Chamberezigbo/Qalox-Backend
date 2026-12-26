const prisma = require("../util/prisma");

/**
 * Shared read-side logic for the UserNotification feed (admin/teacher/student).
 * Write-side lives in res/util/notify.js (createNotification), called from
 * the actual trigger points elsewhere in the codebase.
 */

// Prisma treats a filter whose value is undefined as "no filter", so a missing recipient would match every
// recipient. Refuse before asking the database anything.
const requireRecipient = (recipientType, recipientId) => {
  const typeOk = typeof recipientType === "string" && recipientType !== "";
  if (!typeOk || !Number.isInteger(recipientId) || recipientId <= 0) {
    throw new Error("A notification query needs a recipient type and a valid recipient id");
  }
};

const listNotifications = async ({ recipientType, recipientId, page = 1, limit = 20 }) => {
  requireRecipient(recipientType, recipientId);
  const where = { recipientType, recipientId };
  const [notifications, total, unreadCount] = await Promise.all([
    prisma.userNotification.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.userNotification.count({ where }),
    prisma.userNotification.count({ where: { ...where, isRead: false } }),
  ]);

  return {
    notifications,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
    unreadCount,
  };
};

const markRead = async ({ recipientType, recipientId, notificationId }) => {
  requireRecipient(recipientType, recipientId);
  const result = await prisma.userNotification.updateMany({
    where: { id: notificationId, recipientType, recipientId },
    data: { isRead: true },
  });
  return result.count > 0;
};

const markAllRead = async ({ recipientType, recipientId }) => {
  requireRecipient(recipientType, recipientId);
  await prisma.userNotification.updateMany({
    where: { recipientType, recipientId, isRead: false },
    data: { isRead: true },
  });
};

module.exports = { listNotifications, markRead, markAllRead };
