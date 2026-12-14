const prisma = require("../../util/prisma");
const campusScope = require("../../util/campusScope");
const { parseIsoDate, weekDays, summarizeStudent, toIso } = require("../../util/attendanceWeek");

/**
 * Read-only view of the attendance each teacher keeps, for admins.
 *   GET /attendance/teachers     teachers who take attendance, with their classes
 *   GET /attendance/broadsheet   one teacher's class for one week (Monday to Friday)
 *   GET /attendance/stats        one day's counts across every class: marked, present, late, absent, rate
 * A teacher takes attendance for the classes they are assigned to (see AttendanceService), so
 * that is the list shown here. A campus sub-admin only sees their own campuses' teachers and classes.
 */

const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });

exports.listTeachers = async (req, res, next) => {
  try {
    const assignments = await prisma.teacherAssignment.findMany({
      where: {
        classId: { not: null },
        staff: campusScope.withScope({ schoolId: req.schoolId }, campusScope.staffWhere(req)),
        ...(campusScope.isRestricted(req) ? { class: campusScope.classWhere(req) } : {}),
      },
      select: {
        staff: { select: { id: true, name: true, registrationNumber: true } },
        class: { select: { id: true, name: true, customName: true, campusId: true } },
      },
    });

    const byTeacher = new Map();
    for (const a of assignments) {
      if (!a.class || !a.staff) continue;
      const entry = byTeacher.get(a.staff.id) ?? { ...a.staff, classes: new Map() };
      entry.classes.set(a.class.id, a.class);
      byTeacher.set(a.staff.id, entry);
    }

    const data = [...byTeacher.values()]
      .map((t) => ({ ...t, classes: [...t.classes.values()].sort((x, y) => x.name.localeCompare(y.name)) }))
      .sort((x, y) => x.name.localeCompare(y.name));
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

exports.broadsheet = async (req, res, next) => {
  try {
    const staffId = Number(req.query.staffId);
    const classId = Number(req.query.classId);
    const groupId = req.query.groupId ? Number(req.query.groupId) : null;
    if (!Number.isInteger(staffId) || !Number.isInteger(classId)) return bad(res, "staffId and classId are required");

    const anchor = req.query.weekStart ? parseIsoDate(String(req.query.weekStart)) : new Date();
    if (!anchor) return bad(res, "weekStart must be a date like 2026-11-09");
    const days = weekDays(anchor);

    // The class and teacher must be this admin's to see, and the teacher must actually take attendance for it.
    const [cls, teacher, assignment] = await Promise.all([
      prisma.class.findFirst({
        where: campusScope.withScope({ id: classId, schoolId: req.schoolId }, campusScope.classWhere(req)),
        select: { id: true, name: true, customName: true },
      }),
      prisma.staff.findFirst({
        where: campusScope.withScope({ id: staffId, schoolId: req.schoolId }, campusScope.staffWhere(req)),
        select: { id: true, name: true, registrationNumber: true },
      }),
      prisma.teacherAssignment.findFirst({ where: { staffId, classId }, select: { id: true } }),
    ]);
    if (!cls || !teacher) return bad(res, "Teacher or class not found", 404);
    if (!assignment) return bad(res, `${teacher.name} does not take attendance for ${cls.name}`, 404);

    if (groupId !== null) {
      const group = await prisma.classGroup.findFirst({ where: { id: groupId, classId }, select: { id: true } });
      if (!group) return bad(res, "That group does not belong to the selected class", 404);
    }

    const [students, records] = await Promise.all([
      prisma.student.findMany({
        where: { schoolId: req.schoolId, classId, status: "active", ...(groupId !== null ? { classGroupId: groupId } : {}) },
        select: { id: true, name: true, surname: true, otherNames: true, registrationNumber: true },
        orderBy: { surname: "asc" },
      }),
      prisma.attendance.findMany({
        where: { classId, date: { gte: new Date(`${days[0]}T00:00:00.000Z`), lte: new Date(`${days[4]}T00:00:00.000Z`) } },
        select: { studentId: true, date: true, status: true, markedByStaff: { select: { name: true } } },
      }),
    ]);

    const statusOf = new Map(records.map((r) => [`${r.studentId}|${r.date.toISOString().slice(0, 10)}`, r.status]));

    // Per day: was attendance taken, and by whom (the teacher, or someone else covering).
    const daySummary = days.map((date) => {
      const rows = records.filter((r) => r.date.toISOString().slice(0, 10) === date);
      return {
        date,
        taken: rows.length > 0,
        markedBy: [...new Set(rows.map((r) => r.markedByStaff?.name).filter(Boolean))],
      };
    });

    const rows = students.map((s) => {
      const statuses = days.map((d) => statusOf.get(`${s.id}|${d}`) ?? null);
      return { ...s, days: statuses, ...summarizeStudent(statuses) };
    });

    const present = rows.reduce((a, r) => a + r.present, 0);
    const absent = rows.reduce((a, r) => a + r.absent, 0);
    const late = rows.reduce((a, r) => a + r.late, 0);
    const marked = present + absent + late;

    res.json({
      success: true,
      data: {
        teacher,
        class: cls,
        week: { start: days[0], end: days[4], days },
        daySummary,
        students: rows,
        totals: { present, absent, late, classRate: marked > 0 ? Math.round(((present + late) / marked) * 100) : 0, daysTaken: daySummary.filter((d) => d.taken).length },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /attendance/stats?date=YYYY-MM-DD
 *
 * { success, data: { date, isSchoolDay, classes: { total, marked, notMarked },
 *                    students: { marked, present, late, absent }, rate } }
 *
 * One day across every class this admin can see. A class counts when a teacher could take its register
 * that day: it is in scope, has a teacher assigned (one of the in-scope teachers GET /attendance/teachers
 * lists) and has an active student. It is marked once any active student has an attendance row on the
 * date. Students are counted from those rows, active students only, as the broadsheet lists nobody else.
 * `rate` counts late as attended, like the broadsheet's class rate, and is null until something is marked.
 *
 * `date` is optional and read in UTC like every date here; it defaults to today in UTC. There is no
 * holiday calendar, so isSchoolDay only says Monday to Friday: a weekday holiday just shows as unmarked.
 */
exports.stats = async (req, res, next) => {
  try {
    // Attendance has no school of its own, so the class query below is what keeps this to one school;
    // without a schoolId Prisma would drop that condition and count every school's classes.
    if (!req.schoolId) return bad(res, "School ID is required");

    const requested = req.query?.date;
    const date = requested === undefined || requested === "" ? parseIsoDate(toIso(new Date())) : parseIsoDate(requested);
    if (!date) return bad(res, "date must be a date like 2026-11-09");

    const classes = await prisma.class.findMany({
      where: campusScope.withScope(
        {
          schoolId: req.schoolId,
          assignments: { some: { staff: campusScope.withScope({ schoolId: req.schoolId }, campusScope.staffWhere(req)) } },
          students: { some: { status: "active" } },
        },
        campusScope.classWhere(req)
      ),
      select: { id: true },
    });
    const classIds = classes.map((c) => c.id);

    // This depends on the classes above, so it cannot run beside them; with none there is nothing to count.
    const rows =
      classIds.length === 0
        ? []
        : await prisma.attendance.groupBy({
            by: ["classId", "status"],
            where: { date, classId: { in: classIds }, student: { status: "active" } },
            _count: { _all: true },
          });

    // A class with any row is marked; a student is counted only as present, late or absent.
    const markedClasses = new Set();
    const perStatus = new Map();
    for (const row of rows) {
      markedClasses.add(row.classId);
      perStatus.set(row.status, (perStatus.get(row.status) ?? 0) + row._count._all);
    }
    const present = perStatus.get("present") ?? 0;
    const late = perStatus.get("late") ?? 0;
    const absent = perStatus.get("absent") ?? 0;
    const marked = present + late + absent;
    const weekday = date.getUTCDay(); // 0 = Sunday

    res.json({
      success: true,
      data: {
        date: toIso(date),
        isSchoolDay: weekday >= 1 && weekday <= 5,
        classes: { total: classIds.length, marked: markedClasses.size, notMarked: classIds.length - markedClasses.size },
        students: { marked, present, late, absent },
        rate: marked > 0 ? Math.round(((present + late) / marked) * 100) : null,
      },
    });
  } catch (error) {
    next(error);
  }
};
