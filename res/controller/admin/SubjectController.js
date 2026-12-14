const prisma = require("../../util/prisma");
const campusScope = require("../../util/campusScope");

// ✅ Create a new subject
exports.createSubject = async (req, res, next) => {
       try {
         const { campusId, name, code } = req.body;

         const {schoolId} = req;
     
         if (!schoolId || !name) {
           return res.status(400).json({
             success: false,
             message: "schoolId and name are required",
           });
         }
     
         // A restricted admin creates subjects only in their own campuses; one with no
         // campus would belong to nobody they can reach.
         if (campusScope.isRestricted(req) && (campusId == null || campusId === "")) {
           return res.status(403).json({ success: false, message: "Choose one of your campuses for this subject" });
         }
         campusScope.assertCampusAllowed(req, campusId);
         if (campusId != null && campusId !== "") {
           const campus = await prisma.campus.findFirst({ where: { id: Number(campusId), schoolId }, select: { id: true } });
           if (!campus) return res.status(404).json({ success: false, message: "Campus not found" });
         }

         // Check for existing subject with same name in same school/campus
         const existing = await prisma.subject.findFirst({
           where: {
             schoolId,
             campusId,
             name: { equals: name},
           },
         });
     
         if (existing) {
           return res.status(400).json({
             success: false,
             message: "A subject with this name already exists for this school/campus",
           });
         }
     
         // Create subject
         const subject = await prisma.subject.create({
           data: {
             schoolId,
             campusId,
             name,
             code,
           },
         });
     
         res.status(201).json({
           success: true,
           message: "Subject created successfully",
           subject,
         });
       } catch (err) {
         next(err);
       }
};


// ✅ View All Subjects (with optional filters)
exports.getAllSubjects = async (req, res, next) => {
  try {
    const { campusId, name } = req.query;

  // schoolId from auth middleware
  const schoolId = req.schoolId;

    campusScope.assertCampusAllowed(req, campusId);
    const filters = {};
    if (schoolId) filters.schoolId = parseInt(schoolId);
    if (campusId) filters.campusId = parseInt(campusId);
    if (name) filters.name = { contains: name};

    const subjects = await prisma.subject.findMany({
      where: campusScope.withScope(filters, campusScope.subjectWhere(req)),
      orderBy: { createdAt: "desc" },
      include: {
        campus: {
          select: { id: true, name: true },
        },
      },
    });

    res.json({ success: true, count: subjects.length, subjects });
  } catch (err) {
    next(err);
  }
};

// A class + subject pair as one comparable value, for telling which pairs are in a list and which are not.
const pairKey = ({ classId, subjectId }) => `${classId}:${subjectId}`;

/**
 * GET /api/admin/subjects/stats
 *
 * { success, data: { classesWithoutSubjects, unassignedSubjects, classSubjectsWithoutTeacher } }
 *
 * The gaps in the school's curriculum set-up, for the counters above the subject list:
 *   classesWithoutSubjects       classes with no subject linked, so no CAs or exams exist for them
 *   unassignedSubjects           subjects linked to no class at all
 *   classSubjectsWithoutTeacher  class + subject pairs that no teacher is assigned to
 *
 * Counts only what the admin's own campuses hold (a head admin's scope is the whole school). The
 * scope is req.campusIds, set by attachSchoolId from the database; the query string is never read,
 * so no campus named in it can widen the numbers.
 */
exports.getSubjectStats = async (req, res, next) => {
  try {
    const schoolId = Number(req.schoolId);
    if (!schoolId) return res.status(400).json({ success: false, message: "School ID is required" });

    // The classes this admin can reach, as a Class `where`.
    const classesInScope = campusScope.withScope({ schoolId }, campusScope.classWhere(req));

    // Counts and lean lists only: no class, subject or teacher row is loaded.
    const [classesWithoutSubjects, unassignedSubjects, classSubjects, assignments] = await Promise.all([
      // `ClassSubject` (capital C) is what the relation is called on the Class model.
      prisma.class.count({
        where: campusScope.withScope({ schoolId, ClassSubject: { none: {} } }, campusScope.classWhere(req)),
      }),
      prisma.subject.count({
        where: campusScope.withScope({ schoolId, classSubjects: { none: {} } }, campusScope.subjectWhere(req)),
      }),
      prisma.classSubject.findMany({
        where: { class: classesInScope },
        select: { classId: true, subjectId: true },
      }),
      // An assignment with no class or no subject says nothing about a class + subject pair, so it
      // is left out. (TeacherAssignment has no schoolId: it belongs to a school through its class.)
      prisma.teacherAssignment.findMany({
        where: { classId: { not: null }, subjectId: { not: null }, class: classesInScope },
        select: { classId: true, subjectId: true },
      }),
    ]);

    // Prisma cannot ask "pairs with no matching row in another table", so it is answered here.
    const taught = new Set(assignments.map(pairKey));
    const classSubjectsWithoutTeacher = classSubjects.filter((pair) => !taught.has(pairKey(pair))).length;

    res.status(200).json({
      success: true,
      data: { classesWithoutSubjects, unassignedSubjects, classSubjectsWithoutTeacher },
    });
  } catch (err) {
    next(err);
  }
};

// ✅ Edit Subject
exports.editSubject = async (req, res, next) => {
       try {
         const { subjectId } = req.params;
         const { name, code, campusId } = req.body;
     
         const subject = await prisma.subject.findFirst({
           where: campusScope.withScope({ id: parseInt(subjectId), schoolId: req.schoolId }, campusScope.subjectWhere(req)),
         });
         if (!subject) {
           return res.status(404).json({ success: false, message: "Subject not found" });
         }

         // Moving a subject to another campus: this school's, and the admin's own.
         if (campusId !== undefined && campusId !== null) {
           campusScope.assertCampusAllowed(req, campusId);
           const campus = await prisma.campus.findFirst({ where: { id: Number(campusId), schoolId: req.schoolId }, select: { id: true } });
           if (!campus) return res.status(404).json({ success: false, message: "Campus not found" });
         } else if (campusId === null && campusScope.isRestricted(req)) {
           return res.status(403).json({ success: false, message: "You do not have access to that campus" });
         }
     
         // Check duplicate name within same school/campus if name is changing
         if (name && name.toLowerCase() !== subject.name.toLowerCase()) {
           const duplicate = await prisma.subject.findFirst({
             where: {
               schoolId: subject.schoolId,
               campusId: campusId ?? subject.campusId,
               name: { equals: name,},
               NOT: { id: subject.id },
             },
           });
     
           if (duplicate) {
             return res.status(400).json({ success: false, message: "Another subject with this name exists" });
           }
         }
     
         const updated = await prisma.subject.update({
           where: { id: subject.id },
           data: { name, code, campusId },
         });
     
         res.json({ success: true, message: "Subject updated successfully", subject: updated });
       } catch (err) {
         next(err);
       }
};
     
// ✅ Delete Subject
exports.deleteSubject = async (req, res, next) => {
       try {
         const { subjectId } = req.params;
     
         const subject = await prisma.subject.findFirst({
           where: campusScope.withScope({ id: parseInt(subjectId), schoolId: req.schoolId }, campusScope.subjectWhere(req)),
         });
         if (!subject) {
           return res.status(404).json({ success: false, message: "Subject not found" });
         }
     
         // Delete related teacher assignments first (to avoid foreign key issues)
         await prisma.teacherAssignment.deleteMany({ where: { subjectId: subject.id } });
     
         await prisma.subject.delete({ where: { id: subject.id } });
     
         res.json({ success: true, message: "Subject deleted successfully" });
       } catch (err) {
         next(err);
       }
};