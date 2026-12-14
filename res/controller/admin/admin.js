const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

const prisma = require("../../util/prisma");
const { logLoginEvent } = require("../../util/logLoginEvent");
const emailService = require("../../Services/EmailService");
const logger = require("../../config/logger");
const { schoolMediaUrl } = require("../public/publicController");
const campusScope = require("../../util/campusScope");

const JWT_SECRET = process.env.JWT_SECRET;

exports.createAdmin = async (req, res, next) => {
  try {
    // For super_admin, ensure schoolId is not provided
    // campusId must be destructured here: createAdminSchema requires it for
    // school_admin, and line ~86 reads it. Without it that read is an
    // undeclared identifier and creating a school_admin throws ReferenceError.
    const { email, password, role, uniqueKey, schoolId, campusId, name } = req.body;
    if (role === "super_admin" && schoolId) {
      return res.status(400).json({
        message: "School ID should not be provided for super admin",
      });
    }

    if (role === "school_admin" && !schoolId) {
      return res.status(400).json({
        message: "School ID is required for school admin",
      });
    }

    // Check if email already in use//
    const existingAdmin = await prisma.admin.findUnique({ where: { email } });
    if (existingAdmin) {
      return res.status(409).json({ message: "Email already exists" });
    }

    //for super admin,validate the uniqueKey
    let matchedSchoolToken = null;
    if (role == "super_admin") {
      if (!uniqueKey) {
        return res.status(400).json({
          message: "Unique key is required for super admin",
        });
      }

      const tokenRecord = await prisma.token.findUnique({
        where: { email },
      });

      if (tokenRecord) {
        // validate unique key and email match
        if (tokenRecord.uniqueKey !== uniqueKey || tokenRecord.email !== email) {
          return res.status(400).json({
            message:
              "Invalid unique key or Email does not match the token record.",
          });
        }

        // Check if token is still active (not already used)
        if (tokenRecord.status !== 'active') {
          return res.status(400).json({
            message:
              "Token is no longer active. It may have already been used.",
          });
        }

        // After successfully validation,update token status to'inactive'
        await prisma.token.update({
          where: { email },
          data: {
            status: "inactive",
          },
        });
      } else {
        // No legacy Token match — check whether this is a marketer-issued
        // SchoolToken instead (generated via the Marketer Portal, keyed by
        // code + schoolEmail rather than email + uniqueKey).
        matchedSchoolToken = await prisma.schoolToken.findUnique({
          where: { code: uniqueKey },
        });

        if (!matchedSchoolToken || matchedSchoolToken.schoolEmail !== email) {
          return res
            .status(404)
            .json({ message: "Token not found for the provided email" });
        }

        if (matchedSchoolToken.status !== "active") {
          return res.status(400).json({
            message:
              "Token is no longer active. It may have already been used.",
          });
        }

        await prisma.schoolToken.update({
          where: { id: matchedSchoolToken.id },
          data: { status: "used" },
        });
      }
    }

    //Hash password//
    const hashPassword = await bcrypt.hash(password, 12);

    // Create admin with dynamic steps assignment
    const adminData = {
      name,
      email,
      password: hashPassword,
      role,
      schoolId: role === "super_admin" ? null : schoolId,
      campusId: role === "super_admin" ? null : campusId,
      pendingSchoolTokenId: matchedSchoolToken ? matchedSchoolToken.id : null,
    };

    // Set steps only for super_admin
    if (role === "super_admin") {
      adminData.steps = 0;
    }


    const admin = await prisma.admin.create({
      data: adminData,
    });

    // Generate JWT token//
    const token = jwt.sign(
      { id: admin.id, role: admin.role }, // { id: admin.id, role: admin.role, schoolId: admin.schoolId },
      JWT_SECRET,
      { expiresIn: "1d" }
    );


    res.status(201).json({ message: "Admin created successfully", data: { token, admin } });
  } catch (error) {
    next(error);
  }
};

const {
  isSchoolSuspended,
  SCHOOL_SUSPENDED_MESSAGE,
  ACCOUNT_SUSPENDED_MESSAGE,
} = require("../../util/schoolSuspension");
const { campusesByAdmin } = require("../../util/subAdminCampuses");

exports.loginAdmin = async (req, res, next) => {
  const { email, password } = req.body;

  try {
    // Check if email exists//
    const admin = await prisma.admin.findUnique({ where: { email } });
    if (!admin) return res.status(401).json({ message: "Admin not found" });

    // Check if password is correct//
    const isPasswordValid = await bcrypt.compare(password, admin.password);
    if (!isPasswordValid)
      return res.status(401).json({ message: "Invalid password" });

    // Suspension is enforced at sign-in too, not only on later requests, so a
    // suspended admin or school gets a clear message instead of a session that
    // then fails on every screen.
    if (admin.isSuspended) {
      return res.status(403).json({ message: ACCOUNT_SUSPENDED_MESSAGE, code: "ACCOUNT_SUSPENDED" });
    }
    if (admin.schoolId && (await isSchoolSuspended(admin.schoolId))) {
      return res.status(403).json({ message: SCHOOL_SUSPENDED_MESSAGE, code: "SCHOOL_SUSPENDED" });
    }

    const firstLogin = !admin.hasLoggedIn;

    // If first time, flip the flag before issuing token (low contention; acceptable)
    if (firstLogin) {
      await prisma.admin.update({
        where: { id: admin.id },
        data: { hasLoggedIn: true }
      });
    }

    // Generate JWT token//
    const token = jwt.sign(
      { id: admin.id, role: admin.role }, // { id: admin.id, role: admin.role, schoolId: admin.schoolId },
      JWT_SECRET,
      { expiresIn: "1d" }
    );

    // Strip the bcrypt hash — `admin` is a bare findUnique with no `select`, so
    // it carries every column including `password`. Everything else on the
    // record (role, permissions, schoolId) is what the portals branch on.
    const { password: _password, ...safeAdmin } = admin;

    // Optionally re-fetch updated admin if you want hasLoggedIn true reflected immediately
    const responseAdmin = firstLogin
      ? { ...safeAdmin, hasLoggedIn: true }
      : safeAdmin;

    await logLoginEvent({ actorType: "admin", actorId: admin.id, schoolId: admin.schoolId, req });

    // Which campuses a restricted sub-admin may work in, for the screens to say so.
    // Everyone else (head admins, unrestricted sub-admins, schools with no campuses)
    // has access to all of them.
    const campuses = (await campusesByAdmin(prisma, [admin])).get(admin.id) ?? [];
    const campusAccess = { all: admin.allCampuses !== false || admin.role !== "sub_admin", campuses };

    res.status(200).json({
      message: "Admin logged in successfully",
      data: { token, admin: { ...responseAdmin, campusAccess }, firstLogin },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/admin/forgot-password
 * Body: { email }
 * Browser-facing counterpart to publicController.forgotPassword — that one
 * sits behind serviceAuth (x-service-key) for portal-to-portal calls, which
 * the school frontend can't hold without exposing it. Always responds with
 * the same generic message regardless of whether the email exists.
 */
exports.forgotPassword = async (req, res, next) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ success: false, message: "Email is required", code: "MISSING_EMAIL" });
    }

    const genericResponse = {
      success: true,
      message: "If an account exists for that email, a password reset link has been sent.",
    };

    const admin = await prisma.admin.findUnique({ where: { email } });
    if (!admin) {
      logger.debug(`[FORGOT_PASSWORD] No account for email`, { email });
      return res.status(200).json(genericResponse);
    }

    const rawToken = crypto.randomBytes(32).toString("hex");
    const hashedToken = crypto.createHash("sha256").update(rawToken).digest("hex");
    const resetPasswordExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await prisma.admin.update({
      where: { id: admin.id },
      data: { resetPasswordToken: hashedToken, resetPasswordExpires },
    });

    const portalUrl = process.env.SCHOOL_PORTAL_URL || "http://localhost:8800";
    const resetLink = `${portalUrl}/reset-password?token=${rawToken}`;

    try {
      await emailService.sendEmail({
        to: admin.email,
        subject: "Reset your Qalox password",
        html: `<p>Hi ${admin.name},</p><p>We received a request to reset your password. This link expires in 1 hour:</p><p><a href="${resetLink}">${resetLink}</a></p><p>If you didn't request this, you can safely ignore this email.</p>`,
      });
      logger.info(`[FORGOT_PASSWORD] Reset email sent`, { email, adminId: admin.id });
    } catch (emailErr) {
      logger.error(`[FORGOT_PASSWORD] Failed to send reset email`, { email, error: emailErr.message });
    }

    res.status(200).json(genericResponse);
  } catch (err) {
    logger.error(`[FORGOT_PASSWORD] Error`, { error: err.message, email: req.body?.email });
    next(err);
  }
};

/**
 * POST /api/admin/reset-password
 * Body: { token, newPassword }
 */
exports.resetPassword = async (req, res, next) => {
  try {
    const { token, newPassword } = req.body;

    if (!token || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "Token and newPassword are required",
        code: "MISSING_FIELDS",
      });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: "New password must be at least 8 characters",
        code: "WEAK_PASSWORD",
      });
    }

    const hashedToken = crypto.createHash("sha256").update(token).digest("hex");
    const admin = await prisma.admin.findFirst({
      where: { resetPasswordToken: hashedToken, resetPasswordExpires: { gt: new Date() } },
    });

    if (!admin) {
      logger.warn(`[RESET_PASSWORD] Invalid or expired token`);
      return res.status(400).json({
        success: false,
        message: "This reset link is invalid or has expired",
        code: "INVALID_OR_EXPIRED_TOKEN",
      });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    await prisma.admin.update({
      where: { id: admin.id },
      data: { password: hashedPassword, resetPasswordToken: null, resetPasswordExpires: null },
    });

    logger.info(`[RESET_PASSWORD] Password reset successfully`, { adminId: admin.id });
    res.status(200).json({ success: true, message: "Password reset successfully" });
  } catch (err) {
    logger.error(`[RESET_PASSWORD] Error`, { error: err.message });
    next(err);
  }
};

/**
 * PATCH /api/admin/change-password
 * Body: { currentPassword, newPassword }
 * A signed-in school admin or sub-admin changing their own password. The current
 * password is asked for again, so a session left open on a shared computer cannot
 * be used to take the account over.
 */
exports.changePassword = async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;

    const admin = await prisma.admin.findUnique({
      where: { id: req.user.id },
      select: { id: true, password: true },
    });
    if (!admin) {
      return res.status(404).json({ success: false, message: "Admin not found", code: "NOT_FOUND" });
    }

    const matches = await bcrypt.compare(currentPassword, admin.password);
    if (!matches) {
      logger.warn(`[CHANGE_PASSWORD] Wrong current password`, { adminId: admin.id });
      // 400, not 401: this is a wrong form field, not a sign-in that has expired,
      // so nothing should treat it as a reason to log the admin out.
      return res.status(400).json({
        success: false,
        message: "Current password is incorrect",
        code: "INVALID_CURRENT_PASSWORD",
      });
    }

    if (newPassword === currentPassword) {
      return res.status(400).json({
        success: false,
        message: "New password must be different from your current password",
        code: "SAME_PASSWORD",
      });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    await prisma.admin.update({
      where: { id: admin.id },
      // A reset link still waiting in their inbox is dropped: the password is settled now.
      data: { password: hashedPassword, resetPasswordToken: null, resetPasswordExpires: null },
    });

    logger.info(`[CHANGE_PASSWORD] Password changed`, { adminId: admin.id });
    res.status(200).json({ success: true, message: "Password changed successfully" });
  } catch (err) {
    logger.error(`[CHANGE_PASSWORD] Error`, { error: err.message });
    next(err);
  }
};

exports.getSchoolAdmins = async (req, res, next) => {
  // schoolId now comes from auth middleware (attachSchoolId)
  const schoolId = req.schoolId;
  if (!schoolId) {
    return res.status(403).json({ message: "Authenticated admin does not have a school assigned" });
  }
  try {
    const admins = await prisma.admin.findMany({
      where: { schoolId: parseInt(schoolId) },
      orderBy: { createdAt: "desc" },
      select: { id: true, name: true, email: true, role: true, steps: true, createdAt: true }
    });
    res.status(200).json({ message: "Admins fetched successfully", count: admins.length, admins });
  } catch (error) {
    next(error);
  }
};

// Both of these were reachable by anyone (update had no authentication at all) and
// could change a role or campus of any admin of any school. They are now head-admin only,
// confined to the caller's own school, and cannot touch a head admin's role, a sub-admin's
// campus access (that is the sub-admin screen) or another school's admins.
const SCHOOL_ADMIN_ROLES = ["super_admin", "school_admin", "sub_admin"];

exports.updateAdmin = async (req, res, next) => {
  const { error } = updateAdminSchema.validate(req.body);
  if (error) return res.status(400).json({ message: error.details[0].message });

  const { id } = req.params;
  const { name, email, password } = req.body;

  try {
    const admin = await prisma.admin.findFirst({
      where: { id: parseInt(id), schoolId: req.schoolId, role: { in: SCHOOL_ADMIN_ROLES } },
      select: { id: true },
    });
    if (!admin) return res.status(404).json({ message: "Admin not found" });

    const updateData = {};
    if (name) updateData.name = name;
    if (email) updateData.email = email;
    // Never stored as typed.
    if (password) updateData.password = await bcrypt.hash(password, 12);

    const updatedAdmin = await prisma.admin.update({
      where: { id: admin.id },
      data: updateData,
      select: { id: true, name: true, email: true, role: true, schoolId: true },
    });
    res.status(200).json({ message: "Admin updated successfully", updatedAdmin });
  } catch (error) {
    next(error);
  }
};

exports.deleteAdmin = async (req, res, next) => {
  const { id } = req.params;
  try {
    const target = parseInt(id);
    if (target === req.user.id) return res.status(400).json({ message: "You cannot delete your own account" });

    const admin = await prisma.admin.findFirst({
      where: { id: target, schoolId: req.schoolId, role: { in: SCHOOL_ADMIN_ROLES } },
      select: { id: true, name: true, email: true },
    });
    if (!admin) return res.status(404).json({ message: "Admin not found" });

    await prisma.$transaction(async (tx) => {
      await tx.adminCampusAccess.deleteMany({ where: { adminId: admin.id } });
      await tx.admin.delete({ where: { id: admin.id } });
    });
    // The record, minus anything secret (this used to return the password hash).
    res.status(200).json({ message: "Admin deleted successfully", admin });
  } catch (error) {
    next(error);
  }
};

exports.checkHealth = async (req, res, next) => {
  try {
    res.status(200).json({
      success: true,
      message: "This server is up and runing",
    });
  } catch (error) {
    next(error);
  }
};

// Return the authenticated admin's schoolId and basic school info
/**
 * GET /api/admin/setup-status
 *
 * Whether this admin's school has finished onboarding, answered server-side in
 * one request.
 *
 * The frontend used to work this out itself by calling /admin/my-school,
 * /admin/campuses and /admin/classes and treating any non-2xx as "this data
 * doesn't exist yet". That conflated "no campuses" with "I wasn't allowed to
 * read the campuses" — and since the campus and class routes sit behind
 * permission and school-scope middleware that /admin/my-school does not, a
 * sub-admin without CAMPUSES_MANAGE, a suspended account, or any transient
 * 500 looked identical to a brand-new school and threw a fully set-up admin
 * back into the setup wizard.
 *
 * Counting here instead means one auth check, one round trip, and a real
 * answer: a failure surfaces as a failure rather than as "needs onboarding".
 * Mounted with authenticateAdmin only, deliberately — this reports on setup
 * state, it does not expose campus or class data.
 */
exports.getSetupStatus = async (req, res, next) => {
  try {
    const admin = await prisma.admin.findUnique({
      where: { id: req.user.id },
      select: { schoolId: true },
    });

    if (!admin) {
      return res.status(404).json({ success: false, message: "Admin not found" });
    }

    const schoolId = admin.schoolId;
    if (!schoolId) {
      return res.status(200).json({
        success: true,
        data: { hasSchool: false, hasCampuses: false, hasClasses: false, currentStep: 1, isComplete: false },
      });
    }

    const [school, campusCount, classCount] = await Promise.all([
      prisma.school.findUnique({ where: { id: schoolId }, select: { id: true } }),
      prisma.campus.count({ where: { schoolId } }),
      prisma.class.count({ where: { schoolId } }),
    ]);

    const hasSchool = Boolean(school);
    const hasCampuses = campusCount > 0;
    const hasClasses = classCount > 0;

    // Step numbers match the wizard's own: 1 school, 2 campus, 3 classes,
    // 5 done. Kept as-is so the client's existing switch still applies.
    let currentStep = 5;
    if (!hasSchool) currentStep = 1;
    else if (!hasCampuses) currentStep = 2;
    else if (!hasClasses) currentStep = 3;

    return res.status(200).json({
      success: true,
      data: { hasSchool, hasCampuses, hasClasses, currentStep, isComplete: currentStep === 5 },
    });
  } catch (error) {
    next(error);
  }
};

exports.getMySchool = async (req, res, next) => {
  try {
    const adminId = req.user.id; // set by authenticateAdmin middleware
    const admin = await prisma.admin.findUnique({
      where: { id: adminId },
      include: {
        school: { select: { id: true, name: true, email: true, prefix: true, logoUrl: true, stampUrl: true, brandColor: true } }
      }
    });
    if (!admin) {
      return res.status(404).json({ message: "Admin not found" });
    }
    if (!admin.schoolId || !admin.school) {
      return res.status(200).json({
        message: "No school assigned to this admin",
        data: { schoolId: null, school: null }
      });
    }
    const [logoUrl, stampUrl] = await Promise.all([
      schoolMediaUrl(admin.school.logoUrl),
      schoolMediaUrl(admin.school.stampUrl),
    ]);
    return res.status(200).json({
      message: "School fetched successfully",
      data: { schoolId: admin.schoolId, school: { ...admin.school, logoUrl, stampUrl } }
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/admin/assessments?page=1&pageSize=50
exports.getSchoolAssessments = async (req, res, next) => {
  try {
    const schoolId = req.schoolId;
    if (!schoolId) {
      return res.status(400).json({ success: false, message: 'School not resolved from token' });
    }

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const pageSize = Math.min(parseInt(req.query.pageSize, 10) || 50, 100);
    const skip = (page - 1) * pageSize;

    // Only scope by school through class relation
    const where = {
      class: { is: campusScope.withScope({ schoolId: Number(schoolId) }, campusScope.classWhere(req)) }
    };

    const [total, assessments] = await Promise.all([
      prisma.continuousAssessment.count({ where }),
      prisma.continuousAssessment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
        select: {
          id: true,
          classId: true,
          subjectId: true,
          name: true,
          maxScore: true,
          createdAt: true,
          class: {
            select: {
              id: true,
              name: true,
              campusId: true,
              campus: { select: { id: true, name: true } }
            }
          },
          subject: { select: { id: true, name: true, code: true } }
        }
      })
    ]);

    return res.json({
      success: true,
      total,
      page,
      pageSize,
      count: assessments.length,
      assessments
    });
  } catch (err) {
    next(err);
  }
};

exports.getOverview = async (req, res, next) => {
  try {
    const schoolId = req.schoolId;
    if (!schoolId) return res.status(400).json({ message: "School ID required" });

    const sid = Number(schoolId);
    // Counts are of the admin's own campuses (a head admin's scope is empty: everything).
    const studentScope = campusScope.studentWhere(req);
    const staffScope = campusScope.staffWhere(req);

    // Run all DB queries in parallel — much faster than sequential awaits
    const [
      totalStudents,
      boysCount,
      girlsCount,
      totalStaff,
      totalCampuses,
      recentExams,
      activeSession
    ] = await Promise.all([
      // Current (active) students only, the same people the Students page counts: withdrawn and graduated ones are left out.
      prisma.student.count({ where: campusScope.withScope({ schoolId: sid, status: "active" }, studentScope) }),
      prisma.student.count({ where: campusScope.withScope({ schoolId: sid, status: "active", gender: "Male" }, studentScope) }),
      prisma.student.count({ where: campusScope.withScope({ schoolId: sid, status: "active", gender: "Female" }, studentScope) }),
      prisma.staff.count({ where: campusScope.withScope({ schoolId: sid }, staffScope) }),
      prisma.campus.count({ where: { schoolId: sid, ...(campusScope.isRestricted(req) ? { id: { in: req.campusIds } } : {}) } }),
      prisma.exam.findMany({
        where: { class: campusScope.withScope({ schoolId: sid }, campusScope.classWhere(req)) },
        orderBy: { createdAt: "desc" },
        take: 5,
        select: {
          id: true,
          name: true,
          createdAt: true,
          class: { select: { name: true, customName: true } },
          subject: { select: { name: true } }
        }
      }),
      prisma.academicSession.findFirst({
        where: { schoolId: sid, isActive: true },
        select: {
          id: true,
          name: true,
          terms: {
            where: { isActive: true },
            select: { id: true, name: true }
          }
        }
      })
    ]);

    // Compute gender percentages
    const totalGender = boysCount + girlsCount;
    const boysPercent = totalGender > 0 ? Math.round((boysCount / totalGender) * 100) : 0;
    const girlsPercent = totalGender > 0 ? 100 - boysPercent : 0;

    return res.status(200).json({
      success: true,
      data: {
        students: {
          total: totalStudents,
          boys: boysPercent,   // percentage
          girls: girlsPercent
        },
        staff: { total: totalStaff },
        campuses: { total: totalCampuses },
        bill: null,   // v2 — no billing model yet
        upcomingExams: recentExams,
        activeSession: activeSession
          ? { id: activeSession.id, name: activeSession.name }
          : null,
        activeTerm: activeSession?.terms[0] ?? null,
        noticeBoard: null  // v2
      }
    });
  } catch (error) {
    next(error);
  }
};
