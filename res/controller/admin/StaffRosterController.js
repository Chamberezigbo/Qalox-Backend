const prisma = require("../../util/prisma");
const logger = require("../../config/logger");
const { buildStaffListWhere } = require("../../util/staffListFilter");
const { isTeacherDuty, normalizeDuty } = require("../../util/staffDuty");
const { EXPORT_ROW_CAP, textCell, genderCell, joinUnique } = require("../../util/listExport");

/**
 * What goes with the staff list: the totals above it and the list as a spreadsheet.
 *   GET /staff/stats    how many staff, how many teach, and how many teachers have nothing assigned
 *   GET /staff/export   every staff member the list's filters match, as columns and rows
 *
 * Both mean the same staff the list does. The where comes from util/staffListFilter, so a campus
 * sub-admin only ever counts or downloads their own campuses' staff.
 *
 * These routes must stay registered above GET /staff/:staffId (see routes/admin/admin.js), or
 * "stats" and "export" are taken for a staff id.
 */

const noSchool = (res) => res.status(400).json({ success: false, message: "School ID is required" });

/**
 * GET /api/admin/staff/stats?campusId=
 *
 * { success, data: { total, teachers, nonTeaching, unassignedTeachers } }
 *
 * `teachers` are the staff whose duty is Teacher, as isTeacherDuty reads it (the same test the
 * teacher portal's login uses), `nonTeaching` is everyone else, and `unassignedTeachers` are
 * teachers with no complete class-and-subject assignment in the Staff module: they can sign in
 * but have nothing to record scores for. Totals for the school, or for the campus named, and not for what
 * the list is showing: only the campus is read from the query.
 */
exports.getStaffStats = async (req, res, next) => {
  try {
    if (!req.schoolId) return noSchool(res);

    const where = buildStaffListWhere(req, { campusId: req.query?.campusId });
    // "Unassigned" means no COMPLETE assignment: recording scores needs a TeacherAssignment row
    // naming BOTH the class and the subject (TeacherService.ensureTeacherCanTouchClass), so a
    // legacy row holding only one of them leaves its teacher just as unable to record.
    const withoutAssignments = {
      ...where,
      AND: [...where.AND, { assignments: { none: { classId: { not: null }, subjectId: { not: null } } } }],
    };

    // Counted per duty and added up here, because who is a teacher is decided by isTeacherDuty
    // (a stray capital or space still makes a Teacher, as it does at login) and not by what the
    // database treats as equal. A school has a handful of distinct duties, so this is a few
    // rows of counts, never the staff themselves.
    const [byDuty, unassignedByDuty] = await Promise.all([
      prisma.staff.groupBy({ by: ["duty"], where, _count: { _all: true } }),
      prisma.staff.groupBy({ by: ["duty"], where: withoutAssignments, _count: { _all: true } }),
    ]);

    const countOf = (groups, include = () => true) =>
      groups.filter((group) => include(group.duty)).reduce((sum, group) => sum + group._count._all, 0);

    const total = countOf(byDuty);
    const teachers = countOf(byDuty, isTeacherDuty);

    res.status(200).json({
      success: true,
      data: {
        total,
        teachers,
        nonTeaching: total - teachers,
        unassignedTeachers: countOf(unassignedByDuty, isTeacherDuty),
      },
    });
  } catch (error) {
    next(error);
  }
};

// Each column is its header and how to read it off a staff member (and what they teach), in one
// place, so the header row and the cells cannot fall out of step.
//
// A staff member has one combined `name`, not a surname, first name and other names, so there is
// one Name column rather than a guess at where each name starts. There is no Status column: staff
// have no status on record. Left out on purpose: the id, salary, next of kin, address, and the
// date employed.
const STAFF_COLUMNS = [
  { header: "Staff ID", cell: (s) => textCell(s.registrationNumber) },
  { header: "Name", cell: (s) => textCell(s.name) },
  { header: "Gender", cell: (s) => genderCell(s.gender) },
  // The standard spelling of a known duty ("teacher " is Teacher), as the stats count it.
  { header: "Duty", cell: (s) => normalizeDuty(s.duty) },
  { header: "Email", cell: (s) => textCell(s.email) },
  { header: "Phone", cell: (s) => textCell(s.phoneNumber) },
  { header: "Campus", cell: (s) => textCell(s.campus?.name) },
  { header: "Classes", cell: (s, taught) => joinUnique(taught.classes) },
  { header: "Subjects", cell: (s, taught) => joinUnique(taught.subjects) },
];

// Only what a column reads. The id is here to match each staff member to what they teach and is
// never a column. A select (not an include) means nothing added to the Staff model later can
// reach the file without a column being written for it.
const STAFF_EXPORT_SELECT = {
  id: true,
  registrationNumber: true,
  name: true,
  gender: true,
  duty: true,
  email: true,
  phoneNumber: true,
  campus: { select: { name: true } },
};

const NOTHING_TAUGHT = { classes: [], subjects: [] };

/**
 * The export itself, apart from the HTTP: `{ columns, rows, total, truncated }`.
 *
 * `total` is how many staff matched; `rows` holds at most `cap` of them, so `rows.length` is
 * smaller than `total` exactly when `truncated` is true. Exported so a test can use a small cap;
 * the handler always uses EXPORT_ROW_CAP.
 *
 * @param {{ schoolId: number, campusIds?: number[] | null, query?: object }} req
 * @param {{ cap?: number }} [options]
 */
async function buildStaffExport(req, { cap = EXPORT_ROW_CAP } = {}) {
  const where = buildStaffListWhere(req, req.query ?? {});

  const [total, staff] = await Promise.all([
    prisma.staff.count({ where }),
    prisma.staff.findMany({
      where,
      // Alphabetical, like a register. The id only settles two staff with the same name, so
      // the same file comes out every time, and so does the cut past the cap.
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: cap,
      select: STAFF_EXPORT_SELECT,
    }),
  ]);

  // What each of them teaches: one query for everyone exported, grouped here, rather than one
  // per person. Scoped to the school as well as to the ids, so it holds on its own.
  const taughtBy = new Map();
  if (staff.length > 0) {
    const assignments = await prisma.teacherAssignment.findMany({
      where: { staffId: { in: staff.map((member) => member.id) }, staff: { schoolId: req.schoolId } },
      select: { staffId: true, class: { select: { name: true } }, subject: { select: { name: true } } },
    });
    for (const assignment of assignments) {
      const taught = taughtBy.get(assignment.staffId) ?? { classes: [], subjects: [] };
      if (assignment.class) taught.classes.push(assignment.class.name);
      if (assignment.subject) taught.subjects.push(assignment.subject.name);
      taughtBy.set(assignment.staffId, taught);
    }
  }

  return {
    columns: STAFF_COLUMNS.map((column) => column.header),
    rows: staff.map((member) =>
      STAFF_COLUMNS.map((column) => column.cell(member, taughtBy.get(member.id) ?? NOTHING_TAUGHT))
    ),
    total,
    truncated: total > staff.length,
  };
}

/**
 * GET /api/admin/staff/export?campusId=&duty=&name=&classId=&subjectId=
 *
 * The filters GET /staff takes, with no paging:
 * { success, data: { columns, rows, total, truncated } }. At most EXPORT_ROW_CAP rows come
 * back; when more match, `truncated` is true and `total` still says how many did.
 */
exports.exportStaff = async (req, res, next) => {
  try {
    if (!req.schoolId) return noSchool(res);

    const data = await buildStaffExport(req);

    // A download is the whole staff list in one go, so leave a trace of who took it and how
    // much. Counts only: no names, and none of the search text.
    logger.info("[STAFF_EXPORT]", {
      schoolId: req.schoolId,
      actorId: req.user?.id ?? null,
      rows: data.rows.length,
      total: data.total,
      truncated: data.truncated,
    });

    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

exports.buildStaffExport = buildStaffExport;
