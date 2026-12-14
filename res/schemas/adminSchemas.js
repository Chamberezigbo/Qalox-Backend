const Joi = require("joi");

exports.createAdminSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().min(6).required(),
  name: Joi.string().required(),
  role: Joi.string().valid("super_admin", "school_admin").required(),
  schoolId: Joi.number().optional(),
  campusId: Joi.when("role", {
    is: "school_admin",
    then: Joi.number().required(),
    otherwise: Joi.forbidden(),
  }),
  uniqueKey: Joi.when("role", {
    is: "super_admin",
    then: Joi.string().required(),
    otherwise: Joi.forbidden(),
  }),
});

exports.updateAdminSchema = Joi.object({
  name: Joi.string().max(255).optional(),
  email: Joi.string().email().optional(),
  password: Joi.string().min(6).optional(),
  role: Joi.string().valid("super_admin", "school_admin").optional(),
  campusId: Joi.number().optional(),
  steps: Joi.number().optional(),
});

exports.loginSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().required(),
});

// PATCH /admin/change-password. At least 8 characters, as the reset link asks for.
// 72 is the most bcrypt reads: anything after that would be silently ignored.
exports.changePasswordSchema = Joi.object({
  currentPassword: Joi.string().required().messages({
    "any.required": "Current password is required",
    "string.empty": "Current password is required",
  }),
  newPassword: Joi.string().min(8).max(72).required().messages({
    "string.min": "New password must be at least 8 characters",
    "string.max": "New password must be at most 72 characters",
    "any.required": "New password is required",
    "string.empty": "New password is required",
  }),
});

exports.studentSchema = Joi.object({
  surname: Joi.string().max(100).required(),
  name: Joi.string().max(100).required(),
  otherNames: Joi.string().max(255).allow("").optional(),
  gender: Joi.string().valid("Male", "Female", "Other").required(),
  dateOfBirth: Joi.date().iso().required(),
  guardianName: Joi.string().max(255).allow("").optional(),
  guardianNumber: Joi.string().pattern(/^[0-9+\-\s]{7,20}$/).allow("").optional(), // allows phone numbers
  guardianEmail: Joi.string().email().max(255).allow("").optional(),
  lifestyle: Joi.string().max(255).allow("").optional(),
  session: Joi.string().max(50).required(),

  // Associations
  // schoolId: Joi.number().integer().required(),
  // The form sends "" for a campus or group that was not chosen; both are optional.
  campusId: Joi.number().integer().allow("", null).optional(),
  classId: Joi.number().integer().required(),
  groupId: Joi.number().integer().allow("", null).optional(),

  // Optional contact info
  email: Joi.string().email().max(255).allow("").optional(),
  // phoneNumber: Joi.string().pattern(/^[0-9+\-\s]{7,20}$/).optional(),
});

// Only name and duty are genuinely required. A school often registers a staff
// member before it has their email, start date, next of kin or salary — and
// none of those are needed to use the system, since staff sign in with their
// registration number rather than an email address.
//
// Every optional field below carries .allow("", null): the form posts "" for
// anything left untouched, and Joi's .optional() alone rejects an empty string.
// Joi.date() and Joi.number() reject "" too, which is why dateEmployed and
// payroll need it as much as the string fields do.
exports.staffSchema = Joi.object({
  // Basic info
  name: Joi.string().max(100).required(),
  email: Joi.string().email().max(255).allow("", null).optional(),
  gender: Joi.string().valid("Male", "Female", "Other").allow("", null).optional(),
  phoneNumber: Joi.string().pattern(/^[0-9+\-\s]{7,20}$/).allow("", null).optional(),
  address: Joi.string().max(255).allow("", null).optional(),

  // Job-related info
  duty: Joi.string().max(255).required(),
  nextOfKin: Joi.string().max(255).allow("", null).optional(),
  dateEmployed: Joi.date().iso().allow("", null).optional(),
  payroll: Joi.number().precision(2).allow("", null).optional(), // decimal salary

  // Associations
  campusId: Joi.number().integer().allow(null).optional(),
  // schoolId will come from middleware, so no need to pass here
});

// Same empty-string treatment as staffSchema — editing a staff member and
// clearing a field they no longer have must be allowed, not rejected.
exports.editStaffSchema = Joi.object({
  // Basic info
  name: Joi.string().max(100).optional(),
  email: Joi.string().email().max(255).allow("", null).optional(),
  gender: Joi.string().valid("Male", "Female", "Other").allow("", null).optional(),
  phoneNumber: Joi.string().pattern(/^[0-9+\-\s]{7,20}$/).allow("", null).optional(),
  address: Joi.string().max(255).allow("", null).optional(),

  // Job-related info
  duty: Joi.string().max(255).optional(),
  nextOfKin: Joi.string().max(255).allow("", null).optional(),
  dateEmployed: Joi.date().iso().allow("", null).optional(),
  payroll: Joi.number().precision(2).allow("", null).optional(), // decimal salary

  // Associations
  campusId: Joi.number().integer().allow(null).optional(),
  // schoolId will come from middleware, so no need to pass here
});

exports.assignTeacherSchema = Joi.object({
  staffId: Joi.number().integer().required(),
  classId: Joi.number().integer().required(),
  subjectId: Joi.number().integer().required(),
});

// The full list of class + subject pairs one teacher teaches (an empty list removes them all).
exports.setStaffAssignmentsSchema = Joi.object({
  assignments: Joi.array()
    .items(
      Joi.object({
        classId: Joi.number().integer().required(),
        subjectId: Joi.number().integer().required(),
      })
    )
    .max(500)
    .required(),
});

// ✅ Validation schema for creating/updating classes
exports.classSchema = Joi.object({
  name: Joi.string().max(100).required(),
  campusId: Joi.number().integer().optional(), // optional since not all schools have campuses
  customName: Joi.string().max(255).allow("").optional(), // custom class name (if school uses custom naming)
  staffId: Joi.number().integer().allow(null).optional(), // optional, assign class teacher at creation
  department: Joi.string().max(100).allow("").optional(), // e.g. Sciences, Arts, Commercial, Social Sciences
});

// ✅ Validation schema for class groups
exports.classGroupSchema = Joi.object({
  classId: Joi.number().integer().required(),
  name: Joi.string().max(100).required(), // e.g., "JS1A", "SS2B"
  staffId: Joi.number().integer().allow(null).optional(), // the group's class teacher
});

// PUT /admin/remark-scheme/:schemeId. The scheme's name and its whole list of rules, which
// replace whatever is saved. Scores are whole numbers from 0 to 100 (an average is out of
// 100) and a rule's range must not run backwards.
//
// Scores must be real numbers, not "50": the validator checks the body but passes the
// original on, so nothing here is converted for the handler. For the same reason the text
// is trimmed where it is saved (AssessmentService.updateRemarkScheme), not here.
const remarkScore = () => Joi.number().strict().integer().min(0).max(100).required();

const remarkRuleSchema = Joi.object({
  minScore: remarkScore(),
  maxScore: remarkScore(),
  remark: Joi.string().trim().min(1).max(500).required().messages({
    "any.required": "Every rule needs a remark",
    "string.empty": "Every rule needs a remark",
    "string.max": "A remark can be at most 500 characters",
  }),
})
  .custom((rule, helpers) => (rule.minScore > rule.maxScore ? helpers.error("rule.range") : rule))
  .messages({ "rule.range": "{{#label}} has a minScore greater than its maxScore" });

exports.updateRemarkSchemeSchema = Joi.object({
  name: Joi.string().trim().min(1).max(100).required().messages({
    "any.required": "Scheme name is required",
    "string.empty": "Scheme name is required",
    "string.max": "Scheme name must be at most 100 characters",
  }),
  // No "any.required" here: Joi hands a schema's messages down to everything inside it, so it
  // would also be shown for a rule's missing minScore, maxScore or remark.
  rules: Joi.array().items(remarkRuleSchema).min(1).max(50).required().messages({
    "array.min": "At least one rule is required",
    "array.max": "A scheme can have at most 50 rules",
  }),
});