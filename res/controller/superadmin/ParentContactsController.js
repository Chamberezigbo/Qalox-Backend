const prisma = require("../../util/prisma");
const logger = require("../../config/logger");

/**
 * Super-admin parent contact directory.
 *
 * Every parent phone number on the platform, across all schools, from two
 * sources merged into one list:
 *   - "account":  registered Parent logins (the phone they sign in with)
 *   - "guardian": the guardian number typed on a student record whose parent
 *                 has not claimed an account yet
 * Rows are deduped by the normalised international number, with the richer
 * account row winning, so one human never appears twice in a broadcast list.
 */

// "0803 123-4567" -> "2348031234567": digits only, international, no plus —
// the exact form wa.me links expect. Mirrors the school portal's normaliser.
const toWhatsappDigits = (raw) => {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = `234${digits.slice(1)}`;
  return digits;
};

const fullName = (first, last) => `${first || ""} ${last || ""}`.trim();

const parseFilters = (query) => {
  const schoolId = Number(query.schoolId);
  const source = ["account", "guardian"].includes(query.source) ? query.source : "";
  const search = typeof query.search === "string" ? query.search.trim().toLowerCase() : "";
  return {
    schoolId: Number.isInteger(schoolId) && schoolId > 0 ? schoolId : undefined,
    source,
    search,
  };
};

/**
 * Fetch + merge + dedupe the whole directory for one schoolId filter.
 * Platform scale is a handful of schools, so doing the merge in JS keeps the
 * paged table, "copy all numbers" and the CSV export reading the exact same
 * deduped list — a SQL UNION across two shapes could not share the dedupe rule.
 */
const buildDirectory = async (schoolId) => {
  const [parents, guardianStudents, schools] = await Promise.all([
    prisma.parent.findMany({
      where: {
        phone: { not: null },
        ...(schoolId ? { children: { some: { schoolId } } } : {}),
      },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        children: {
          select: {
            name: true,
            surname: true,
            school: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { name: "asc" },
    }),
    prisma.student.findMany({
      where: {
        parentId: null,
        status: "active",
        guardianNumber: { not: null },
        ...(schoolId ? { schoolId } : {}),
      },
      select: {
        name: true,
        surname: true,
        guardianName: true,
        guardianNumber: true,
        guardianEmail: true,
        school: { select: { id: true, name: true } },
      },
      orderBy: { name: "asc" },
    }),
    prisma.school.findMany({
      where: { isSuspended: false },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);

  const rows = [];
  const byPhone = new Map();

  for (const parent of parents) {
    const whatsappPhone = toWhatsappDigits(parent.phone);
    if (whatsappPhone.length < 7 || byPhone.has(whatsappPhone)) continue;
    const row = {
      key: `acc-${parent.id}`,
      name: parent.name.trim(),
      phone: parent.phone.trim(),
      whatsappPhone,
      email: parent.email || null,
      source: "account",
      schools: [...new Set(parent.children.map((c) => c.school.name.trim()))],
      children: [...new Set(parent.children.map((c) => fullName(c.name, c.surname)))],
    };
    byPhone.set(whatsappPhone, row);
    rows.push(row);
  }

  for (const student of guardianStudents) {
    const whatsappPhone = toWhatsappDigits(student.guardianNumber);
    if (whatsappPhone.length < 7) continue;
    const childName = fullName(student.name, student.surname);
    const schoolName = student.school.name.trim();

    const existing = byPhone.get(whatsappPhone);
    if (existing) {
      // Same number as a known contact: fold the child in instead of a new row.
      if (!existing.children.includes(childName)) existing.children.push(childName);
      if (!existing.schools.includes(schoolName)) existing.schools.push(schoolName);
      continue;
    }

    const row = {
      key: `gua-${whatsappPhone}`,
      name: (student.guardianName || "").trim() || `Parent of ${childName}`,
      phone: student.guardianNumber.trim(),
      whatsappPhone,
      email: student.guardianEmail || null,
      source: "guardian",
      schools: [schoolName],
      children: [childName],
    };
    byPhone.set(whatsappPhone, row);
    rows.push(row);
  }

  rows.sort((a, b) => a.name.localeCompare(b.name));

  return { rows, schools };
};

const applyRowFilters = (rows, { source, search }) => {
  let filtered = rows;
  if (source) filtered = filtered.filter((row) => row.source === source);
  if (search) {
    const searchDigits = search.replace(/\D/g, "");
    filtered = filtered.filter(
      (row) =>
        row.name.toLowerCase().includes(search) ||
        (row.email || "").toLowerCase().includes(search) ||
        row.schools.some((name) => name.toLowerCase().includes(search)) ||
        row.children.some((child) => child.toLowerCase().includes(search)) ||
        (searchDigits.length >= 3 && row.whatsappPhone.includes(searchDigits))
    );
  }
  return filtered;
};

/**
 * GET /api/parent-contacts?page&limit&search&schoolId&source
 */
exports.getParentContacts = async (req, res, next) => {
  try {
    const filters = parseFilters(req.query);
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.max(1, Math.min(200, parseInt(req.query.limit) || 50));

    const { rows, schools } = await buildDirectory(filters.schoolId);
    const stats = {
      total: rows.length,
      accounts: rows.filter((row) => row.source === "account").length,
      guardians: rows.filter((row) => row.source === "guardian").length,
    };

    const filtered = applyRowFilters(rows, filters);
    const data = filtered.slice((page - 1) * limit, page * limit);

    res.json({
      success: true,
      data: {
        data,
        meta: {
          total: filtered.length,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(filtered.length / limit)),
        },
        stats,
        schools,
      },
    });
  } catch (err) {
    logger.error("[PARENT CONTACTS] Failed to list contacts", { error: err.message });
    next(err);
  }
};

/**
 * GET /api/parent-contacts/phone-numbers?search&schoolId&source
 *
 * The full (unpaged) filtered list, slimmed down — feeds "copy all numbers"
 * and the CSV export so bulk actions always cover every matching contact,
 * not just the visible page.
 */
exports.getParentContactPhoneNumbers = async (req, res, next) => {
  try {
    const filters = parseFilters(req.query);
    const { rows } = await buildDirectory(filters.schoolId);
    const filtered = applyRowFilters(rows, filters);

    res.json({
      success: true,
      data: {
        count: filtered.length,
        contacts: filtered.map((row) => ({
          name: row.name,
          phone: row.phone,
          whatsappPhone: row.whatsappPhone,
          source: row.source,
          schools: row.schools,
        })),
      },
    });
  } catch (err) {
    logger.error("[PARENT CONTACTS] Failed to list phone numbers", { error: err.message });
    next(err);
  }
};
