const prisma = require("../../util/prisma");
const logger = require("../../config/logger");
const { buildStudentListWhere } = require("../../util/studentListFilter");
const { EXPORT_ROW_CAP, textCell, genderCell, dateCell } = require("../../util/listExport");

/**
 * What goes with the student list: the totals above it and the list as a spreadsheet.
 *   GET /students/stats    current, male, female, withdrawn and graduated students
 *   GET /students/export   every student the list's filters match, as columns and rows
 *
 * Both mean the same students the list does. The where comes from util/studentListFilter, so
 * a campus sub-admin only ever counts or downloads their own campuses' students, and the
 * file can never hold a student the list would not have shown.
 */

const noSchool = (res) => res.status(400).json({ success: false, message: "School ID is required" });

/**
 * GET /api/admin/students/stats?campusId=
 *
 * { success, data: { total, male, female, withdrawn, graduated } }
 *
 * total, male and female count current (active) students; withdrawn and graduated count students
 * with that status. These are totals for the school, or for the campus named, and not for what the
 * list is showing: only the campus is read from the query, so a search, a class or a gender
 * picked on the list never changes the numbers above it.
 */
exports.getStudentStats = async (req, res, next) => {
  try {
    if (!req.schoolId) return noSchool(res);

    const { campusId } = req.query ?? {};
    const where = (filters) => buildStudentListWhere(req, { campusId, ...filters });

    // Each count asks the list's own question (current students are the list's default status).
    // male and female take the spellings GENDER_LABELS shows as Male/Female: legacy rows hold
    // "M"/"F" (and case variants, which MySQL's ci collation matches), and the export beside
    // these counters calls those students Male/Female, so the numbers and the file agree.
    // Counts only: no student row is loaded.
    const [total, male, female, withdrawn, graduated] = await Promise.all([
      prisma.student.count({ where: where({}) }),
      prisma.student.count({ where: where({ gender: { in: ["Male", "M"] } }) }),
      prisma.student.count({ where: where({ gender: { in: ["Female", "F"] } }) }),
      prisma.student.count({ where: where({ status: "withdrawn" }) }),
      prisma.student.count({ where: where({ status: "graduated" }) }),
    ]);

    res.status(200).json({ success: true, data: { total, male, female, withdrawn, graduated } });
  } catch (error) {
    next(error);
  }
};

// Each column is its header and how to read it off a student, in one place, so the header row
// and the cells cannot fall out of step.
//
// Left out on purpose: the student's id and parent link, the photo, the email, the lifestyle
// note, fee category, and the withdrawal reason. There is no "Address" column because a
// student has no address on record (the guardian's contact is the phone and email below).
const STUDENT_COLUMNS = [
  { header: "Reg. No.", cell: (s) => textCell(s.registrationNumber) },
  { header: "Surname", cell: (s) => textCell(s.surname) },
  { header: "First name", cell: (s) => textCell(s.name) },
  // Stored as "" when there are none; a file should say "not recorded" the same way everywhere.
  { header: "Other names", cell: (s) => textCell(s.otherNames) },
  { header: "Gender", cell: (s) => genderCell(s.gender) },
  { header: "Date of birth", cell: (s) => dateCell(s.dateOfBirth) },
  { header: "Class", cell: (s) => textCell(s.class?.name) },
  { header: "Group", cell: (s) => textCell(s.classGroup?.name) },
  // A student's campus is their own, else their class's (see util/campusScope).
  { header: "Campus", cell: (s) => textCell(s.campus?.name ?? s.class?.campus?.name) },
  { header: "Status", cell: (s) => textCell(s.status) },
  { header: "Parent/Guardian", cell: (s) => textCell(s.guardianName) },
  { header: "Parent phone", cell: (s) => textCell(s.guardianNumber) },
  { header: "Parent email", cell: (s) => textCell(s.guardianEmail) },
];

// Only what a column reads. A select (not an include) means nothing added to the Student model
// later, a photo or a parent link or anything else, can reach the file without a column being
// written for it.
const STUDENT_EXPORT_SELECT = {
  registrationNumber: true,
  surname: true,
  name: true,
  otherNames: true,
  gender: true,
  dateOfBirth: true,
  status: true,
  guardianName: true,
  guardianNumber: true,
  guardianEmail: true,
  class: { select: { name: true, campus: { select: { name: true } } } },
  classGroup: { select: { name: true } },
  campus: { select: { name: true } },
};

/**
 * The export itself, apart from the HTTP: `{ columns, rows, total, truncated }`.
 *
 * `total` is how many students matched; `rows` holds at most `cap` of them, so `rows.length`
 * is smaller than `total` exactly when `truncated` is true. Exported so a test can use a small
 * cap; the handler always uses EXPORT_ROW_CAP.
 *
 * @param {{ schoolId: number, campusIds?: number[] | null, query?: object }} req
 * @param {{ cap?: number }} [options]
 */
async function buildStudentExport(req, { cap = EXPORT_ROW_CAP } = {}) {
  const where = buildStudentListWhere(req, req.query ?? {});

  const [total, students] = await Promise.all([
    prisma.student.count({ where }),
    prisma.student.findMany({
      where,
      // Surname, then first name: a register is read alphabetically. The id only settles two
      // students with the same name, so the same file comes out every time, and so does the
      // cut when there are more students than the cap.
      orderBy: [{ surname: "asc" }, { name: "asc" }, { id: "asc" }],
      take: cap,
      select: STUDENT_EXPORT_SELECT,
    }),
  ]);

  return {
    columns: STUDENT_COLUMNS.map((column) => column.header),
    rows: students.map((student) => STUDENT_COLUMNS.map((column) => column.cell(student))),
    total,
    truncated: total > students.length,
  };
}

/**
 * GET /api/admin/students/export?campusId=&name=&gender=&classId=&classGroupId=&status=
 *
 * The filters GET /students takes, with no paging:
 * { success, data: { columns, rows, total, truncated } }. At most EXPORT_ROW_CAP rows come
 * back; when more match, `truncated` is true and `total` still says how many did.
 */
exports.exportStudents = async (req, res, next) => {
  try {
    if (!req.schoolId) return noSchool(res);

    const data = await buildStudentExport(req);

    // A download is a whole register in one go, so leave a trace of who took it and how much.
    // Counts only: no names, and none of the search text.
    logger.info("[STUDENT_EXPORT]", {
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

exports.buildStudentExport = buildStudentExport;
