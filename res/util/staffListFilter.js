const campusScope = require("./campusScope");

/**
 * Which staff a request means.
 *
 * One function for everything that has to agree about it: the staff list (GET /staff),
 * the numbers above it (GET /staff/stats) and the spreadsheet (GET /staff/export). Each
 * used to need its own copy of these rules, and a copy that drifts shows an admin a
 * count, or a file, that does not match the list beside it.
 *
 * `filters` is what GET /staff reads from its query string:
 *   name       part of the staff member's name
 *   campusId   a campus the admin names; it must be one they may work in
 *   duty       the duty, e.g. "Teacher"
 *   classId, subjectId   staff with an assignment to that class / that subject
 *
 * The result is `{ schoolId, AND: [...] }`. The first entry of AND is the admin's own
 * campus scope (`{}` for an admin with none), so a restricted admin sees their campuses'
 * staff whether or not they name one. Throws an AppError (403) when the named campus is
 * not one of theirs, so call it inside the handler's try/catch.
 *
 * @param {{ schoolId: number, campusIds?: number[] | null }} req
 * @param {{ name?: string, campusId?: unknown, duty?: string, classId?: string, subjectId?: string }} [filters]
 * @returns {{ schoolId: number, AND: object[] }} a prisma `where` for `staff`
 */
function buildStaffListWhere(req, filters = {}) {
  const { name, campusId, duty, classId, subjectId } = filters;

  const where = {
    schoolId: req.schoolId, // ✅ ensures only staff of this school
    AND: [campusScope.staffWhere(req)], // a restricted admin sees only their campuses' staff (a campusId-null, school-wide member is excluded)
  };

  if (name) {
    where.AND.push({
      name: { contains: name, },
    });
  }

  if (campusId) {
    campusScope.assertCampusAllowed(req, campusId);
    where.AND.push({ campusId: Number(campusId) });
  }

  if (duty) {
    where.AND.push({ duty: { equals: duty } });
  }

  if (classId) {
    where.AND.push({
      assignments: {
        some: {
          classId: Number(classId),
        },
      },
    });
  }

  if (subjectId) {
    where.AND.push({
      assignments: {
        some: {
          subjectId: Number(subjectId),
        },
      },
    });
  }

  return where;
}

module.exports = { buildStaffListWhere };
