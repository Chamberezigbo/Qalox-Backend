const prisma = require("../util/prisma");
const logger = require("../config/logger");
const PushService = require("./PushService");
const campusScope = require("../util/campusScope");

/**
 * Puts a school notice where the people it is for will see it: in the bell of every teacher, student
 * and parent it is addressed to (the same bell that shows results and fee alerts) and, for anybody who
 * switched pop-up alerts on, as a pop-up. Before this, a notice was only written down for the admin's
 * own history (and sent as an SMS when the admin ticked that), and nothing in the other portals showed it.
 *
 * Audiences, as the admin picks them: "teachers" (every staff member of the school), "students",
 * "parents" (every parent account linked to a student), or "all" of those. A campus-restricted
 * sub-admin reaches only their own campuses' people, exactly as for the SMS.
 *
 * Teachers and students are given a UserNotification, a parent a ParentAlert (a parent's alerts are
 * kept per child, so it is filed under the parent's first child). Called once the notice itself is saved.
 * It never throws: a problem here is logged and the notice stays sent.
 */

const ROWS_PER_INSERT = 1000;

const chunked = (list, size) => {
  const chunks = [];
  for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
  return chunks;
};

/** A pop-up for each of these people, not awaited. A notice is written for everybody it goes to, so its text is shown as written. */
function popUp(recipientType, ids, { title, message, broadcastId }) {
  if (ids.length === 0) return;
  try {
    const sent = PushService.notifyUsers(recipientType, ids, {
      title,
      body: message,
      url: PushService.roleHomeUrl(recipientType),
      // One tag per notice: two notices in a row are two pop-ups, not one replacing the other.
      tag: `notice-${broadcastId}`,
    });
    if (sent && typeof sent.catch === "function") sent.catch(() => {});
  } catch (err) {
    /* a pop-up is only a bonus */
  }
}

/** Saves one audience's rows, then (only if that worked) gives them their pop-up. Returns how many were saved. */
async function saveAndPopUp(label, rows, save, recipientType, ids, notice) {
  try {
    for (const chunk of chunked(rows, ROWS_PER_INSERT)) await save(chunk);
  } catch (err) {
    logger.error("[NOTICE_DELIVERY] Could not save the notice for one audience", { audience: label, broadcastId: notice.broadcastId, error: err.message });
    return 0;
  }
  popUp(recipientType, ids, notice);
  return rows.length;
}

/**
 * @param {{ schoolId: number, recipientType: "all"|"parents"|"teachers"|"students", title: string, message: string, broadcastId: number, req?: object }} input
 *   `req` is the admin's request, only used to apply a campus-restricted sub-admin's campuses.
 * @returns {Promise<{ teachers: number, students: number, parents: number }>} how many people got it in their bell
 */
async function deliverNotice({ schoolId, recipientType, title, message, broadcastId, req }) {
  const delivered = { teachers: 0, students: 0, parents: 0 };
  try {
    const notice = { title, message, broadcastId };
    const wantsTeachers = recipientType === "teachers" || recipientType === "all";
    const wantsStudents = recipientType === "students" || recipientType === "all";
    const wantsParents = recipientType === "parents" || recipientType === "all";

    if (wantsTeachers) {
      const staff = await prisma.staff.findMany({
        where: campusScope.withScope({ schoolId }, campusScope.staffWhere(req)),
        select: { id: true },
      });
      const ids = staff.map((s) => s.id);
      const rows = ids.map((recipientId) => ({ recipientType: "teacher", recipientId, schoolId, title, message, type: "notice" }));
      delivered.teachers = await saveAndPopUp("teachers", rows, (data) => prisma.userNotification.createMany({ data }), "teacher", ids, notice);
    }

    if (wantsStudents || wantsParents) {
      const students = await prisma.student.findMany({
        where: campusScope.withScope({ schoolId, status: "active" }, campusScope.studentWhere(req)),
        select: { id: true, parentId: true },
        orderBy: { id: "asc" },
      });

      if (wantsStudents) {
        const ids = students.map((s) => s.id);
        const rows = ids.map((recipientId) => ({ recipientType: "student", recipientId, schoolId, title, message, type: "notice" }));
        delivered.students = await saveAndPopUp("students", rows, (data) => prisma.userNotification.createMany({ data }), "student", ids, notice);
      }

      if (wantsParents) {
        // One alert per parent, however many of their children are in the school.
        const firstChildOf = new Map();
        for (const student of students) {
          if (student.parentId && !firstChildOf.has(student.parentId)) firstChildOf.set(student.parentId, student.id);
        }
        const ids = [...firstChildOf.keys()];
        const alertText = `${title}: ${message}`; // an alert has no title of its own
        const rows = ids.map((parentId) => ({ parentId, studentId: firstChildOf.get(parentId), type: "general", message: alertText }));
        delivered.parents = await saveAndPopUp("parents", rows, (data) => prisma.parentAlert.createMany({ data }), "parent", ids, notice);
      }
    }
  } catch (err) {
    logger.error("[NOTICE_DELIVERY] Could not deliver the notice in-app", { broadcastId, error: err && err.message });
  }
  return delivered;
}

module.exports = { deliverNotice };
