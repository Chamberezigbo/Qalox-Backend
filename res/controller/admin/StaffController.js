const prisma = require('../../util/prisma');
const { generateUniqueIdentifier } = require("../../Models/generateUniqueIdentifier");
const { createNotification } = require("../../util/notify");
const { normalizeDuty } = require("../../util/staffDuty");
const campusScope = require("../../util/campusScope");

/**
 * Register a new staff
 */
exports.createStaff = async (req, res, next) => {
  try {
    const schoolId = req.schoolId;   // set by your auth middleware

    const {
      name,
      email,
      gender,
      phoneNumber,
      address,
      duty,       // e.g. "Teacher", "Accountant"
      nextOfKin,
      dateEmployed,
      payroll,
      campusId,
    } = req.body;

    // A campus named in the form has to be this school's, and a restricted admin's own.
    // A restricted admin's staff member always gets one of their campuses.
    const staffCampusId = campusScope.campusForNewRecord(req, Number.isInteger(campusId) ? campusId : null);
    if (staffCampusId != null) {
      const campus = await prisma.campus.findFirst({ where: { id: staffCampusId, schoolId }, select: { id: true } });
      if (!campus) return res.status(404).json({ success: false, message: "Campus not found" });
    }

    // Get the school prefix
    const school = await prisma.school.findUnique({
      where: { id: schoolId },
      select: { prefix: true },
    });
    if (!school) {
      return res.status(404).json({ message: "School not found" });
    }

    const uniqueId = generateUniqueIdentifier(school.prefix, "STA");

    // An empty string means "left blank" for these optional fields — store
    // null rather than "" so it matches every other "not provided" case.
    const normalizedPhoneNumber = phoneNumber?.trim() || null;
    const normalizedAddress = address?.trim() || null;
    const normalizedNextOfKin = nextOfKin?.trim() || null;
    const normalizedGender = gender?.trim() || null;

    // Joi accepts "   " as a string, but a duty of only spaces is no duty at all.
    const normalizedDuty = normalizeDuty(duty);
    if (!normalizedDuty) {
      return res.status(400).json({ success: false, message: "Duty is required" });
    }

    // Email especially has to become null rather than "": the column is
    // unique, and MySQL allows any number of NULLs under a unique index but
    // treats "" as a real value — so a second staff member saved with a blank
    // email would collide with the first and fail on P2002.
    const normalizedEmail = email?.trim() || null;

    // Number("") is 0, so a blank salary would otherwise be stored as 0.00 and
    // read back as a real figure rather than "not recorded".
    const normalizedPayroll =
      payroll === "" || payroll === null || payroll === undefined ? null : Number(payroll);

    // Only when one was actually given. `findUnique({ where: { email: undefined } })`
    // throws rather than returning null, so an unguarded check here is what
    // blocked registering any staff member without an email.
    if (normalizedEmail) {
      const existingStaff = await prisma.staff.findUnique({
        where: { email: normalizedEmail },
      });
      if (existingStaff) {
        return res.status(409).json({
          success: false,
          message: "A staff with this email already exists.",
        });
      }
    }

    // ✅ Create staff
    const newStaff = await prisma.staff.create({
      data: {
        schoolId,
        campusId: staffCampusId,
        name,
        email: normalizedEmail,
        gender: normalizedGender,
        phoneNumber: normalizedPhoneNumber,
        address: normalizedAddress,
        duty: normalizedDuty,
        nextOfKin: normalizedNextOfKin,
        registrationNumber: uniqueId,
        dateEmployed: dateEmployed ? new Date(dateEmployed) : null,
        payroll: normalizedPayroll,
      },
    });

    res.status(201).json({
      success: true,
      message: "Staff registered successfully",
      staff: newStaff,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/admin/staff/bulk-upload
 * Create many staff from parsed CSV rows in one request.
 * Each row is processed independently — a bad row doesn't block the rest.
 *
 * Body: { rows: [{ name, email, duty, gender?, phoneNumber?, address?,
 *   nextOfKin?, dateEmployed?, payroll?, campusName? }] }
 */
exports.bulkCreateStaff = async (req, res, next) => {
  try {
    const schoolId = req.schoolId;
    const { rows } = req.body;

    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "rows must be a non-empty array",
        code: "MISSING_ROWS",
      });
    }

    if (rows.length > 500) {
      return res.status(400).json({
        success: false,
        message: "A single bulk upload is limited to 500 rows",
        code: "TOO_MANY_ROWS",
      });
    }

    const school = await prisma.school.findUnique({
      where: { id: schoolId },
      select: { prefix: true },
    });
    if (!school) {
      return res.status(404).json({ success: false, message: "School not found" });
    }

    // MySQL's Prisma client doesn't support `mode: "insensitive"` (Postgres-only),
    // so pre-fetch campuses once and match case-insensitively in JS
    const allCampuses = await prisma.campus.findMany({
      where: { schoolId, ...(campusScope.isRestricted(req) ? { id: { in: req.campusIds } } : {}) },
    });
    const findCampusByName = (n) => allCampuses.find((c) => c.name.trim().toLowerCase() === n.trim().toLowerCase());

    const results = [];
    let successCount = 0;
    let failureCount = 0;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNumber = i + 1;

      try {
        const { name, email, duty, gender, phoneNumber, address, nextOfKin, dateEmployed, payroll, campusName } = row;

        if (!name || !email || !duty) {
          results.push({ row: rowNumber, success: false, error: "Missing required field(s): name, email, duty" });
          failureCount++;
          continue;
        }

        const existingStaff = await prisma.staff.findUnique({ where: { email } });
        if (existingStaff) {
          results.push({ row: rowNumber, success: false, error: `A staff with email "${email}" already exists` });
          failureCount++;
          continue;
        }

        let campusId = null;
        if (campusName) {
          const campusRecord = findCampusByName(campusName);
          if (!campusRecord) {
            results.push({ row: rowNumber, success: false, error: `Campus "${campusName}" not found` });
            failureCount++;
            continue;
          }
          campusId = campusRecord.id;
        }
        if (campusId == null && campusScope.isRestricted(req)) {
          if (req.campusIds.length !== 1) {
            results.push({ row: rowNumber, success: false, error: "Campus is required" });
            failureCount++;
            continue;
          }
          campusId = req.campusIds[0];
        }

        const uniqueId = generateUniqueIdentifier(school.prefix, "STA");

        const created = await prisma.staff.create({
          data: {
            schoolId,
            campusId,
            name,
            email,
            gender,
            phoneNumber,
            address,
            duty: normalizeDuty(duty) ?? duty,
            nextOfKin,
            registrationNumber: uniqueId,
            dateEmployed: dateEmployed ? new Date(dateEmployed) : null,
            payroll,
          },
          select: { id: true, name: true, email: true, registrationNumber: true },
        });

        results.push({ row: rowNumber, success: true, staff: created });
        successCount++;
      } catch (rowError) {
        results.push({ row: rowNumber, success: false, error: rowError.message });
        failureCount++;
      }
    }

    res.status(200).json({
      success: true,
      message: `Bulk upload complete: ${successCount} created, ${failureCount} failed`,
      data: { successCount, failureCount, results },
    });
  } catch (error) {
    next(error);
  }
};

exports.updateStaff = async (req, res, next) => {
  try {
    const { staffId } = req.params;
    const value = req.body;

    // Ensure staff exists
    const existingStaff = await prisma.staff.findFirst({
      where: campusScope.withScope({ id: Number(staffId), schoolId: req.schoolId }, campusScope.staffWhere(req)),
    });

    if (!existingStaff) {
      return res.status(404).json({
        success: false,
        message: "Staff not found",
      });
    }

    // ✅ Check duplicate email if email is being updated
    if (value.email) {
      const duplicateEmail = await prisma.staff.findFirst({
        where: {
          email: value.email,
          NOT: { id: Number(staffId) }, // exclude the current staff
        },
      });

      if (duplicateEmail) {
        return res.status(409).json({
          success: false,
          message: "A staff with this email already exists.",
        });
      }
    }

    // An empty string means "clear this field" for these optional fields —
    // store null rather than "" so it matches every other "not provided" case.
    for (const key of ["phoneNumber", "address", "nextOfKin"]) {
      if (typeof value[key] === "string") value[key] = value[key].trim() || null;
    }

    // The edit schema now accepts "" for the optional fields (clearing one is
    // legitimate), but the body used to go to the database as it arrived: a
    // blank email would be stored as "" and collide under the unique index,
    // and a blank date or salary is not a valid DateTime or Decimal at all.
    // Each is turned into null here, the same way createStaff does.
    const data = { ...value };

    if ("email" in data) data.email = data.email?.trim() || null;
    if ("gender" in data) data.gender = data.gender?.trim() || null;
    if ("dateEmployed" in data) {
      data.dateEmployed = data.dateEmployed ? new Date(data.dateEmployed) : null;
    }
    if ("payroll" in data) {
      data.payroll = data.payroll === "" || data.payroll == null ? null : Number(data.payroll);
    }
    if ("duty" in data) {
      const duty = normalizeDuty(data.duty);
      if (!duty) {
        return res.status(400).json({ success: false, message: "Duty cannot be empty" });
      }
      data.duty = duty;
    }

    // Never a move to another school, and a restricted admin stays inside their campuses.
    delete data.schoolId;
    delete data.id;
    if (data.campusId != null) {
      campusScope.assertCampusAllowed(req, data.campusId);
      const campus = await prisma.campus.findFirst({ where: { id: Number(data.campusId), schoolId: req.schoolId }, select: { id: true } });
      if (!campus) return res.status(404).json({ success: false, message: "Campus not found" });
      data.campusId = campus.id;
    } else if ("campusId" in data && campusScope.isRestricted(req)) {
      // Clearing the campus would make the record school-wide, out of this admin's reach.
      return res.status(403).json({ success: false, message: "You do not have access to that campus" });
    }

    // Update staff
    const updatedStaff = await prisma.staff.update({
      where: { id: Number(staffId) },
      data,
    });

    res.status(200).json({
      success: true,
      message: "Staff updated successfully",
      staff: updatedStaff,
    });
  } catch (err) {
    next(err);
  }
};

exports.getStaffDetails = async (req, res, next) => {
  try {
    const { staffId } = req.params;
    const staff = await prisma.staff.findFirst({
      where: campusScope.withScope({ id: Number(staffId), schoolId: req.schoolId }, campusScope.staffWhere(req)),
      include: {
        campus: {
          select: { id: true, name: true },
        },
        assignments: {
          include: {
            class: { select: { id: true, name: true } },
            subject: { select: { id: true, name: true, code: true } },
            campus: { select: { id: true, name: true } }
          }
        }
      }
    });

    if (!staff) {
      return res.status(404).json({
        success: false,
        message: "Staff not found",
      });
    }

    res.status(200).json({
      success: true,
      staff,
    });

  } catch (error) {
    next(error);
  }
}

exports.assignTeacher = async (req, res, next) => {
  try {
    const { staffId, classId, subjectId, campusId } = req.body;

    if (!staffId)
      return res.status(400).json({ success: false, message: "staffId is required" });

    // ✅ Ensure staff exists
    const schoolId = req.schoolId;
    const staff = await prisma.staff.findFirst({
      where: campusScope.withScope({ id: parseInt(staffId), schoolId }, campusScope.staffWhere(req)),
    });
    if (!staff) return res.status(404).json({ success: false, message: "Staff not found" });

    // ✅ Optional validations
    let classExists = null;
    if (classId) {
      classExists = await prisma.class.findFirst({
        where: campusScope.withScope({ id: parseInt(classId), schoolId }, campusScope.classWhere(req)),
      });
      if (!classExists) return res.status(404).json({ success: false, message: "Class not found" });
    }

    let subjectExists = null;
    if (subjectId) {
      subjectExists = await prisma.subject.findFirst({
        where: campusScope.withScope({ id: parseInt(subjectId), schoolId }, campusScope.subjectWhere(req)),
      });
      if (!subjectExists) return res.status(404).json({ success: false, message: "Subject not found" });
    }

    if (campusId) {
      campusScope.assertCampusAllowed(req, campusId);
      const campusExists = await prisma.campus.findFirst({ where: { id: parseInt(campusId), schoolId } });
      if (!campusExists) return res.status(404).json({ success: false, message: "Campus not found" });
    }

    // ✅ Build dynamic filter
    const whereCondition = {
      staffId: parseInt(staffId),
      ...(classId && { classId: parseInt(classId) }),
      ...(subjectId && { subjectId: parseInt(subjectId) }),
      ...(campusId && { campusId: parseInt(campusId) }),
    };

    // ✅ Check if assignment already exists with those params
    const existing = await prisma.teacherAssignment.findFirst({ where: whereCondition });

    let assignment;
    if (existing) {
      // Update if found
      assignment = await prisma.teacherAssignment.update({
        where: { id: existing.id },
        data: {
          ...(classId && { classId: parseInt(classId) }),
          ...(subjectId && { subjectId: parseInt(subjectId) }),
          ...(campusId && { campusId: parseInt(campusId) }),
        },
      });
    } else {
      // Create if not found
      assignment = await prisma.teacherAssignment.create({
        data: {
          staffId: parseInt(staffId),
          ...(classId && { classId: parseInt(classId) }),
          ...(subjectId && { subjectId: parseInt(subjectId) }),
          ...(campusId && { campusId: parseInt(campusId) }),
        },
      });
    }

    // Notify the teacher of a new assignment — fire-and-forget.
    if (!existing) {
      const parts = [];
      if (classExists) parts.push(`class ${classExists.name}`);
      if (subjectExists) parts.push(`subject ${subjectExists.name}`);
      createNotification({
        recipientType: "teacher",
        recipientId: staff.id,
        schoolId: staff.schoolId,
        title: "New class assignment",
        message: `You've been assigned to ${parts.join(" / ") || "a new assignment"}.`,
        type: "assignment",
      });
    }

    res.status(200).json({
      success: true,
      message: existing
        ? "Teacher assignment updated successfully"
        : "Teacher assigned successfully",
      assignment,
    });
  } catch (err) {
    next(err);
  }
};


// GET /staff?name=John&campusId=1&duty=Teacher&classId=2&subjectId=3&page=1&pageSize=7
exports.getAllStaff = async (req, res, next) => {
  try {
    const schoolId = req.schoolId; // ✅ injected by middleware (auth)

    let {
      name,
      campusId,
      duty,
      classId,
      subjectId,
      page = 1,
      pageSize = 7,
    } = req.query;

    page = parseInt(page);
    pageSize = parseInt(pageSize);

    const filters = {
      schoolId, // ✅ ensures only staff of this school
      AND: [campusScope.staffWhere(req)], // a restricted admin sees their campuses' staff and school-wide staff
    };

    if (name) {
      filters.AND.push({
        name: { contains: name, },
      });
    }

    if (campusId) {
      campusScope.assertCampusAllowed(req, campusId);
      filters.AND.push({ campusId: Number(campusId) });
    }

    if (duty) {
      filters.AND.push({ duty: { equals: duty } });
    }

    if (classId) {
      filters.AND.push({
        assignments: {
          some: {
            classId: Number(classId),
          },
        },
      });
    }

    if (subjectId) {
      filters.AND.push({
        assignments: {
          some: {
            subjectId: Number(subjectId),
          },
        },
      });
    }

    const total = await prisma.staff.count({
      where: filters,
    });

    const staff = await prisma.staff.findMany({
      where: filters,
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        campus: true,
        assignments: {
          include: {
            class: true,
            subject: true,
            campus: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    res.status(200).json({
      success: true,
      pagination: {
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      },
      staff,
    });
  } catch (err) {
    next(err);
  }
};

// StaffController.js
exports.deleteStaff = async (req, res, next) => {
  try {
    const { staffId } = req.params;

    // ✅ Ensure staff exists
    const existingStaff = await prisma.staff.findFirst({
      where: campusScope.withScope({ id: Number(staffId), schoolId: req.schoolId }, campusScope.staffWhere(req)),
    });

    if (!existingStaff) {
      return res.status(404).json({
        success: false,
        message: "Staff not found",
      });
    }

    // ✅ Delete all teacher assignments linked to staff
    await prisma.teacherAssignment.deleteMany({
      where: { staffId: Number(staffId) },
    });

    // ✅ Finally, delete staff
    await prisma.staff.delete({
      where: { id: Number(staffId) },
    });

    res.status(200).json({
      success: true,
      message: "Staff and related assignments deleted successfully",
    });
  } catch (err) {
    next(err);
  }
};

exports.reassignTeacher = async (req, res, next) => {
  try {
    const schoolId = req.schoolId; // from auth middleware
    const { assignmentId } = req.params;
    const { staffId, newClassId, newSubjectId, newCampusId } = req.body;
    const assignment = await prisma.teacherAssignment.findUnique({
      where: { id: parseInt(assignmentId) },
    });

    if (!assignment) {
      return res.status(404).json({ success: false, message: "Assignment not found" });
    }
    // The assignment belongs to a staff member of this school and one the admin can reach.
    const owner = await prisma.staff.findFirst({
      where: campusScope.withScope({ id: assignment.staffId, schoolId }, campusScope.staffWhere(req)),
      select: { id: true },
    });
    if (!owner) return res.status(404).json({ success: false, message: "Assignment not found" });

    const targetStaffId = staffId ? Number(staffId) : assignment.staffId;
    const targetClassId = newClassId !== undefined ? Number(newClassId) : assignment.classId;
    const targetSubjectId = newSubjectId !== undefined ? Number(newSubjectId) : assignment.subjectId;
    const targetCampusId = newCampusId !== undefined ? Number(newCampusId) : assignment.campusId;
    const staff = await prisma.staff.findFirst({
      where: campusScope.withScope({ id: targetStaffId, schoolId }, campusScope.staffWhere(req)),
    });
    if (!staff) {
      return res.status(404).json({ success: false, message: "Staff not found in your school" });
    }

    if (targetClassId) {
      const cls = await prisma.class.findFirst({
        where: campusScope.withScope({ id: targetClassId, schoolId }, campusScope.classWhere(req)),
      });
      if (!cls) {
        return res.status(404).json({ success: false, message: "Class not found in your school" });
      }
    }

    if (targetSubjectId) {
      const subject = await prisma.subject.findFirst({
        where: campusScope.withScope({ id: targetSubjectId, schoolId }, campusScope.subjectWhere(req)),
      });
      if (!subject) {
        return res.status(404).json({ success: false, message: "Subject not found in your school" });
      }
    }

    if (targetCampusId) {
      campusScope.assertCampusAllowed(req, targetCampusId);
      const campus = await prisma.campus.findUnique({
        where: { id: targetCampusId, schoolId },
      });
      if (!campus) {
        return res.status(404).json({ success: false, message: "Campus not found in your school" });
      }
    }

    const duplicate = await prisma.teacherAssignment.findFirst({
      where: {
        staffId: targetStaffId,
        classId: targetClassId,
        subjectId: targetSubjectId,
        campusId: targetCampusId,
        NOT: { id: assignment.id },
      },
    });
    if (duplicate) {
      return res.status(400).json({ success: false, message: "An identical assignment already exists" });
    }

    const updated = await prisma.teacherAssignment.update({
      where: { id: assignment.id },
      data: {
        staffId: targetStaffId,
        classId: targetClassId,
        subjectId: targetSubjectId,
        campusId: targetCampusId,
      },
      include: {
        staff: { select: { id: true, name: true } },
        class: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true } },
        campus: { select: { id: true, name: true } },
      },
    });

    res.status(200).json({ success: true, message: "Teacher reassigned successfully", assignment: updated });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/admin/staff/:staffId/assignments
 * Body: { assignments: [{ classId, subjectId }, ...] }
 *
 * Sets the whole list of class + subject pairs a teacher teaches. Pairs already
 * on the teacher are left exactly as they are, pairs missing from the list are
 * removed, and new pairs are added, all in one transaction, so an edit applies
 * completely or not at all. (Assigning one pair at a time can add, but nothing
 * else could remove an assignment.)
 *
 * A campus-restricted admin only changes assignments to classes in their own
 * campuses; a teacher's assignments to other campuses' classes are left alone.
 */
exports.setStaffAssignments = async (req, res, next) => {
  try {
    const schoolId = req.schoolId;
    const staffId = Number(req.params.staffId);
    if (!Number.isInteger(staffId)) {
      return res.status(400).json({ success: false, message: "Invalid staff id" });
    }

    const staff = await prisma.staff.findFirst({
      where: campusScope.withScope({ id: staffId, schoolId }, campusScope.staffWhere(req)),
      select: { id: true, schoolId: true },
    });
    if (!staff) return res.status(404).json({ success: false, message: "Staff not found" });

    // The list as a set: the same pair twice means once.
    const wanted = new Map();
    for (const { classId, subjectId } of req.body.assignments) {
      wanted.set(`${classId}:${subjectId}`, { classId: Number(classId), subjectId: Number(subjectId) });
    }
    const pairs = [...wanted.values()];

    // Every class and subject named must belong to this school (and the admin's campuses).
    const classIds = [...new Set(pairs.map((p) => p.classId))];
    const subjectIds = [...new Set(pairs.map((p) => p.subjectId))];
    const [classes, subjects] = await Promise.all([
      classIds.length
        ? prisma.class.findMany({
            where: campusScope.withScope({ id: { in: classIds }, schoolId }, campusScope.classWhere(req)),
            select: { id: true, name: true },
          })
        : [],
      subjectIds.length
        ? prisma.subject.findMany({
            where: campusScope.withScope({ id: { in: subjectIds }, schoolId }, campusScope.subjectWhere(req)),
            select: { id: true, name: true },
          })
        : [],
    ]);
    if (classes.length !== classIds.length) {
      return res.status(404).json({ success: false, message: "Class not found" });
    }
    if (subjects.length !== subjectIds.length) {
      return res.status(404).json({ success: false, message: "Subject not found" });
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const existing = await tx.teacherAssignment.findMany({ where: { staffId } });

      // Rows for classes this admin cannot reach are not theirs to remove.
      let reachable = null; // null = everything
      if (campusScope.isRestricted(req)) {
        const own = await tx.class.findMany({
          where: campusScope.withScope(
            { id: { in: existing.map((r) => r.classId).filter((id) => id != null) }, schoolId },
            campusScope.classWhere(req)
          ),
          select: { id: true },
        });
        reachable = new Set(own.map((c) => c.id));
      }

      const kept = new Set();
      const removeIds = [];
      for (const row of existing) {
        if (reachable && !reachable.has(row.classId)) continue;
        const key = `${row.classId}:${row.subjectId}`;
        if (wanted.has(key) && !kept.has(key)) kept.add(key); // the first row for a wanted pair stays
        else removeIds.push(row.id); // not wanted any more, or a repeat of one that stays
      }
      const toAdd = pairs.filter((p) => !kept.has(`${p.classId}:${p.subjectId}`));

      if (removeIds.length) await tx.teacherAssignment.deleteMany({ where: { id: { in: removeIds }, staffId } });
      if (toAdd.length) await tx.teacherAssignment.createMany({ data: toAdd.map((p) => ({ staffId, ...p })) });

      return { removed: removeIds.length, added: toAdd, kept: kept.size };
    });

    // One note to the teacher, not one per pair — fire-and-forget like assignTeacher.
    if (outcome.added.length || outcome.removed) {
      const className = new Map(classes.map((c) => [c.id, c.name]));
      const subjectName = new Map(subjects.map((s) => [s.id, s.name]));
      const parts = [];
      if (outcome.added.length) {
        parts.push(
          `Added: ${outcome.added.map((p) => `${subjectName.get(p.subjectId)} (${className.get(p.classId)})`).join(", ")}.`
        );
      }
      if (outcome.removed) parts.push(`${outcome.removed} removed.`);
      createNotification({
        recipientType: "teacher",
        recipientId: staff.id,
        schoolId: staff.schoolId,
        title: "Your class assignments changed",
        message: parts.join(" "),
        type: "assignment",
      });
    }

    const assignments = await prisma.teacherAssignment.findMany({
      where: { staffId },
      include: { class: { select: { id: true, name: true } }, subject: { select: { id: true, name: true } } },
      orderBy: { id: "asc" },
    });

    res.status(200).json({
      success: true,
      message: "Assignments updated",
      data: { added: outcome.added.length, removed: outcome.removed, unchanged: outcome.kept, assignments },
    });
  } catch (error) {
    next(error);
  }
};
