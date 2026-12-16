const campusScope = require("./campusScope");

/**
 * Which students a request means.
 *
 * One function for everything that has to agree about it: the student list
 * (GET /students), the numbers above it (GET /students/stats) and the spreadsheet
 * (GET /students/export). Each used to need its own copy of these rules, and a copy that
 * drifts shows an admin a count, or a file, that does not match the list beside it.
 *
 * `filters` is what GET /students reads from its query string:
 *   status                  "withdrawn" or "graduated"; anything else means current (active) students
 *   campusId                a campus the admin names; it must be one they may work in
 *   name                    matches the first name or the surname
 *   gender, classId, classGroupId
 *
 * The admin's own campus scope is added whether or not a campus is named, so leaving it
 * out shows no more than their campuses. Throws an AppError (403) when the named campus
 * is not one of theirs, so call it inside the handler's try/catch.
 *
 * @param {{ schoolId: number, campusIds?: number[] | null }} req
 * @param {{ status?: unknown, campusId?: unknown, name?: string, gender?: string, classId?: string, classGroupId?: string }} [filters]
 * @returns {object} a prisma `where` for `student`
 */
function buildStudentListWhere(req, filters = {}) {
  const { campusId, name, gender, classId, classGroupId, status } = filters;

  // Withdrawn students are hidden unless asked for: they are still on record,
  // but are not part of any class's day-to-day list.
  const filter = {
    schoolId: req.schoolId,
    status: ["withdrawn", "graduated"].includes(status) ? status : "active",
  };

  // A campus the client names must be one the admin may work in; the scope itself
  // (below) is added whether or not one is named, so omitting it shows no more.
  const namedCampus = campusScope.resolveCampusParam(req, campusId);
  if (namedCampus !== undefined) filter.campusId = namedCampus;
  // Matches either name field or the registration number — a search for "Daniel"
  // should surface a student named Daniel just as much as one whose surname is
  // Daniel, and typing "CJWS-1020" should find that exact student.
  if (name) {
    filter.OR = [
      { name: { contains: name } },
      { surname: { contains: name } },
      { registrationNumber: { contains: name } },
    ];
  }
  if (gender) filter.gender = gender;
  if (classId) filter.classId = parseInt(classId);
  if (classGroupId) filter.classGroupId = parseInt(classGroupId);

  return campusScope.withScope(filter, campusScope.studentWhere(req));
}

module.exports = { buildStudentListWhere };
