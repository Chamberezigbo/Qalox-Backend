const prisma = require("./prisma");
const logger = require("../config/logger");
const PushService = require("../Services/PushService");

/**
 * The pop-up that goes with a bell notification, for a phone or computer the person switched alerts on
 * for. It opens the notification's own page, or the person's home page when it has none. Its text is the
 * notification's title; the message (which names children and amounts) stays in the bell unless the
 * school asked for details on the lock screen (see PushService.privateBody). Not awaited and unable to
 * throw: the notification is already saved, and a pop-up is only a bonus.
 */
const popUp = (recipientType, recipientId, { title, message, link }) => {
  try {
    const sent = PushService.notifyUser(recipientType, recipientId, {
      title,
      body: PushService.privateBody(message),
      url: link || PushService.roleHomeUrl(recipientType),
    });
    if (sent && typeof sent.catch === "function") sent.catch(() => {});
  } catch (err) {
    /* ignore */
  }
};

/**
 * Create a UserNotification row for an admin/teacher/student recipient.
 * Never throws — a failed notification write shouldn't break the action
 * that triggered it (fee payment, result publish, etc.), so callers can
 * fire-and-forget this.
 * @param {{recipientType: "admin"|"teacher"|"student", recipientId: number, schoolId: number, title: string, message: string, type: string, link?: string}} params
 */
const createNotification = async ({ recipientType, recipientId, schoolId, title, message, type, link }) => {
  try {
    await prisma.userNotification.create({
      data: { recipientType, recipientId, schoolId, title, message, type, link: link || null },
    });
  } catch (err) {
    logger.error("[NOTIFY] Failed to create notification", { recipientType, recipientId, type, error: err.message });
    return;
  }
  popUp(recipientType, recipientId, { title, message, link });
};

module.exports = { createNotification };
