import bcrypt from "bcryptjs";
import crypto from "crypto";
import { Prisma } from "@prisma/client";
import prisma from "../../util/prisma";
import { AppError } from "../../util/AppError";
import { findParentByPhone, normalizeParentPhone } from "../../util/parentPhone";

function generatePassword() {
    // Matches the shape the (previously fake) admin UI already generated —
    // memorable enough to read off a phone screen, random enough to be safe.
    return `Qalox@${crypto.randomBytes(4).toString("hex")}`;
}

/** Case/whitespace differences must never produce two accounts for the same person. */
function normalizeEmail(email: string) {
    return email.trim().toLowerCase();
}

function validateEmail(email: string | null) {
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new AppError("Enter a valid email address or leave it blank", 400);
    }
}

/** True when a Prisma unique-constraint violation was on the given field. */
function isUniqueViolationOn(error: unknown, field: string): boolean {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") return false;
    const target = error.meta?.target as unknown;
    const fields = Array.isArray(target) ? target : typeof target === "string" ? [target] : [];
    return fields.some((name) => String(name).toLowerCase().includes(field.toLowerCase()));
}

interface CreateOrLinkInput {
    schoolId: number;
    name: string;
    email?: string | null;
    phone: string;
    registrationNumbers: string[];
    /** A prisma `where` on Student: the campuses a restricted admin can reach. */
    studentScope?: Record<string, unknown>;
}

interface LinkResult {
    registrationNumber: string;
    ok: boolean;
    reason?: string;
    studentId?: number;
    studentName?: string;
}

interface LinkCandidate {
    id: number;
    regNo: string;
    name: string;
}

export class AdminParentService {
    /**
     * Looks up every requested registration number and sorts them into
     * `results` (already-decided outcomes: not found, or claimed by a
     * different parent) and `toLink` (students that are safe to attach to
     * `existingParentId`, or to a parent not created yet when it's `null`).
     *
     * Read-only on purpose: callers decide whether to actually create a
     * parent / perform the updates, which matters because a brand-new
     * parent should never be created over a batch where nothing is
     * actually linkable — that would leave an orphan account with zero
     * children and a password nobody can use.
     */
    private async classifyLinks(
        schoolId: number,
        existingParentId: number | null,
        registrationNumbers: string[],
        studentScope: Record<string, unknown> = {}
    ): Promise<{ results: LinkResult[]; toLink: LinkCandidate[] }> {
        const trimmed = [...new Set(registrationNumbers.map((r) => r.trim()).filter(Boolean))];
        const students = await prisma.student.findMany({
            where: { schoolId, registrationNumber: { in: trimmed }, ...studentScope },
            select: { id: true, name: true, surname: true, registrationNumber: true, parentId: true },
        });
        const byRegNo = new Map(students.map((s) => [s.registrationNumber, s]));

        const results: LinkResult[] = [];
        const toLink: LinkCandidate[] = [];

        for (const regNo of trimmed) {
            const student = byRegNo.get(regNo);
            if (!student) {
                results.push({
                    registrationNumber: regNo,
                    ok: false,
                    reason: "No student in your school matches that registration number",
                });
                continue;
            }

            const fullName = `${student.name} ${student.surname}`;

            if (student.parentId && student.parentId !== existingParentId) {
                results.push({
                    registrationNumber: regNo,
                    ok: false,
                    reason: `${fullName} is already linked to a different parent's account`,
                });
                continue;
            }

            if (existingParentId != null && student.parentId === existingParentId) {
                // Already linked to this exact parent — nothing to do, not a failure.
                results.push({ registrationNumber: regNo, ok: true, studentId: student.id, studentName: fullName });
                continue;
            }

            toLink.push({ id: student.id, regNo, name: fullName });
        }

        return { results, toLink };
    }

    /** Creates or reuses a parent account by phone and links the requested students. */
    async createOrLinkParent(input: CreateOrLinkInput) {
        const { schoolId, name, email, phone, registrationNumbers, studentScope = {} } = input;

        if (
            !name?.trim() ||
            !phone?.trim() ||
            !Array.isArray(registrationNumbers) ||
            registrationNumbers.filter((r) => r?.trim()).length === 0
        ) {
            throw new AppError("Parent name, phone number and at least one student registration number are required", 400);
        }

        const normalizedPhone = normalizeParentPhone(phone);
        if (normalizedPhone.length < 7 || normalizedPhone.length > 15) {
            throw new AppError("Enter a valid phone number", 400);
        }
        const normalizedEmail = email?.trim() ? normalizeEmail(email) : null;
        validateEmail(normalizedEmail);

        let parent = await findParentByPhone(normalizedPhone);
        const emailParent = normalizedEmail
            ? await prisma.parent.findUnique({ where: { email: normalizedEmail } })
            : null;
        if (parent && emailParent && parent.id !== emailParent.id) {
            throw new AppError("This email and phone number belong to different parent accounts", 409);
        }
        if (emailParent?.phone && normalizeParentPhone(emailParent.phone) !== normalizedPhone) {
            throw new AppError("This email already belongs to an account with a different phone number", 409);
        }
        if (!parent) parent = emailParent;

        let rawPassword: string | null = null;

        const { results, toLink } = await this.classifyLinks(schoolId, parent?.id ?? null, registrationNumbers, studentScope);

        if (!parent) {
            if (toLink.length === 0) {
                // Every requested student was invalid or already claimed —
                // never create an orphan parent account with zero children
                // over that. Surface the first reason directly.
                const failure = results.find((r) => !r.ok);
                throw new AppError(
                    failure?.reason ?? "No valid student to link",
                    failure?.reason?.includes("already linked") ? 409 : 404
                );
            }

            rawPassword = generatePassword();
            const hashed = await bcrypt.hash(rawPassword, 10);
            try {
                parent = await prisma.parent.create({
                    data: { name: name.trim(), email: normalizedEmail, phone: normalizedPhone, password: hashed },
                });
            } catch (error) {
                if (normalizedEmail && isUniqueViolationOn(error, "email")) {
                    // Lost a race with another request creating the same
                    // parent moments ago — reuse it instead of failing the
                    // whole submission. (The classification above ran
                    // against no parent yet, so a student already linked to
                    // *this* just-created-elsewhere parent would show as a
                    // conflict here — rare enough not to chase further.)
                    parent = await prisma.parent.findUnique({ where: { email: normalizedEmail } });
                    rawPassword = null;
                    if (!parent) {
                        throw new AppError("A parent account with this email already exists — try again.", 409);
                    }
                    if (parent.phone && normalizeParentPhone(parent.phone) !== normalizedPhone) {
                        throw new AppError("This email already belongs to an account with a different phone number", 409);
                    }
                } else {
                    throw error;
                }
            }
        }
        if (parent && (parent.phone !== normalizedPhone || (!parent.email && normalizedEmail))) {
            parent = await prisma.parent.update({
                where: { id: parent.id },
                data: {
                    phone: normalizedPhone,
                    ...(!parent.email && normalizedEmail ? { email: normalizedEmail } : {}),
                },
            });
        }

        const linkedStudents: { id: number; name: string; registrationNumber: string }[] = [];
        for (const candidate of toLink) {
            await prisma.student.update({ where: { id: candidate.id }, data: { parentId: parent.id } });
            linkedStudents.push({ id: candidate.id, name: candidate.name, registrationNumber: candidate.regNo });
            results.push({ registrationNumber: candidate.regNo, ok: true, studentId: candidate.id, studentName: candidate.name });
        }

        return {
            id: parent.id,
            name: parent.name,
            email: parent.email,
            phone: parent.phone,
            createdAt: parent.createdAt,
            // Only present the moment the account is first created — never
            // retrievable again afterward, since only the bcrypt hash is kept.
            password: rawPassword,
            linkedStudents,
            results,
        };
    }

    /**
     * Creates parent accounts from an uploaded list of { name, phone, email? } rows.
     *
     * Children are found through the students' guardian phone number (set when
     * students were created or bulk-imported): every student whose Parent Phone
     * matches the row's phone is linked. A row that matches no student is skipped
     * rather than creating an orphan account no list would ever show.
     */
    async bulkCreateParents(
        schoolId: number,
        rows: Array<{ name?: string; phone?: string; email?: string | null }>,
        studentScope: Record<string, unknown> = {}
    ) {
        if (!Array.isArray(rows) || rows.length === 0) {
            throw new AppError("Upload at least one parent row", 400);
        }
        if (rows.length > 500) {
            throw new AppError("Upload at most 500 parents at a time", 400);
        }

        // Every student whose guardian phone can identify a parent, grouped once by
        // that phone, so each row is a map lookup instead of a query.
        const students = await prisma.student.findMany({
            where: { schoolId, guardianNumber: { not: null }, ...studentScope },
            select: { id: true, name: true, surname: true, registrationNumber: true, parentId: true, guardianNumber: true },
        });
        const byGuardianPhone = new Map<string, typeof students>();
        for (const student of students) {
            const digits = (student.guardianNumber ?? "").replace(/\D/g, "");
            if (digits.length < 7) continue;
            const key = normalizeParentPhone(student.guardianNumber as string);
            const group = byGuardianPhone.get(key);
            if (group) group.push(student);
            else byGuardianPhone.set(key, [student]);
        }

        type CreatedParent = {
            id: number; name: string; email: string | null; phone: string | null;
            password: string; children: { id: number; name: string; registrationNumber: string }[];
        };
        type ExistingParent = {
            id: number; name: string; phone: string | null;
            newlyLinked: { id: number; name: string; registrationNumber: string }[];
        };
        type SkippedRow = { row: number; name: string; phone: string; reason: string };

        const created: CreatedParent[] = [];
        const linkedToExisting: ExistingParent[] = [];
        const skipped: SkippedRow[] = [];
        const seenPhones = new Map<string, number>();

        for (let i = 0; i < rows.length; i++) {
            const rowNumber = i + 1;
            const name = typeof rows[i]?.name === "string" ? (rows[i].name as string).trim() : "";
            const rawPhone = typeof rows[i]?.phone === "string" ? (rows[i].phone as string).trim() : "";
            const rawEmail = typeof rows[i]?.email === "string" ? (rows[i].email as string).trim() : "";
            const skip = (reason: string) => skipped.push({ row: rowNumber, name, phone: rawPhone, reason });

            try {
                if (!name || !rawPhone) {
                    skip("Name and phone number are required");
                    continue;
                }
                const normalizedPhone = normalizeParentPhone(rawPhone);
                if (normalizedPhone.length < 7 || normalizedPhone.length > 15) {
                    skip("Enter a valid phone number");
                    continue;
                }
                const firstRowWithPhone = seenPhones.get(normalizedPhone);
                if (firstRowWithPhone) {
                    skip(`Same phone number as row ${firstRowWithPhone} of this file`);
                    continue;
                }
                seenPhones.set(normalizedPhone, rowNumber);

                const normalizedEmail = rawEmail ? normalizeEmail(rawEmail) : null;
                validateEmail(normalizedEmail);

                const existing = await findParentByPhone(normalizedPhone);
                const emailParent = normalizedEmail
                    ? await prisma.parent.findUnique({ where: { email: normalizedEmail } })
                    : null;
                if (emailParent && (!existing || emailParent.id !== existing.id)) {
                    skip("Another parent account already uses this email");
                    continue;
                }

                const matching = byGuardianPhone.get(normalizedPhone) ?? [];
                const linkable = matching.filter((s) => s.parentId === null);

                if (existing) {
                    const newlyLinked: { id: number; name: string; registrationNumber: string }[] = [];
                    for (const student of linkable) {
                        await prisma.student.update({ where: { id: student.id }, data: { parentId: existing.id } });
                        student.parentId = existing.id;
                        newlyLinked.push({ id: student.id, name: `${student.name} ${student.surname}`, registrationNumber: student.registrationNumber ?? "" });
                    }
                    linkedToExisting.push({ id: existing.id, name: existing.name, phone: existing.phone, newlyLinked });
                    continue;
                }

                if (linkable.length === 0) {
                    skip(
                        matching.length === 0
                            ? "No student's Parent Phone matches this number — correct it, or use Create Parent to pick the children"
                            : "Every student with this Parent Phone is already linked to another parent account"
                    );
                    continue;
                }

                const rawPassword = generatePassword();
                const hashed = await bcrypt.hash(rawPassword, 10);
                let parent;
                try {
                    parent = await prisma.parent.create({
                        data: { name, email: normalizedEmail, phone: normalizedPhone, password: hashed },
                    });
                } catch (error) {
                    if (isUniqueViolationOn(error, "email")) {
                        skip("Another parent account already uses this email");
                        continue;
                    }
                    throw error;
                }

                const children: { id: number; name: string; registrationNumber: string }[] = [];
                for (const student of linkable) {
                    await prisma.student.update({ where: { id: student.id }, data: { parentId: parent.id } });
                    student.parentId = parent.id;
                    children.push({ id: student.id, name: `${student.name} ${student.surname}`, registrationNumber: student.registrationNumber ?? "" });
                }

                created.push({
                    id: parent.id,
                    name: parent.name,
                    email: parent.email,
                    phone: parent.phone,
                    // Shown (and downloadable) once, right after the upload — only the hash is stored.
                    password: rawPassword,
                    children,
                });
            } catch (error) {
                skip(error instanceof AppError ? error.message : "Could not process this row");
            }
        }

        return {
            created,
            linkedToExisting,
            skipped,
            totals: { rows: rows.length, created: created.length, linkedToExisting: linkedToExisting.length, skipped: skipped.length },
        };
    }

    /** Links one or more additional students to an already-existing parent. */
    async linkChildren(schoolId: number, parentId: number, registrationNumbers: string[], studentScope: Record<string, unknown> = {}) {
        if (!Array.isArray(registrationNumbers) || registrationNumbers.filter((r) => r?.trim()).length === 0) {
            throw new AppError("At least one student registration number is required", 400);
        }

        const parent = await prisma.parent.findFirst({
            where: { id: parentId, children: { some: { schoolId, ...studentScope } } },
        });
        if (!parent) throw new AppError("Parent not found", 404);

        const { results, toLink } = await this.classifyLinks(schoolId, parent.id, registrationNumbers, studentScope);

        const linkedStudents: { id: number; name: string; registrationNumber: string }[] = [];
        for (const candidate of toLink) {
            await prisma.student.update({ where: { id: candidate.id }, data: { parentId: parent.id } });
            linkedStudents.push({ id: candidate.id, name: candidate.name, registrationNumber: candidate.regNo });
            results.push({ registrationNumber: candidate.regNo, ok: true, studentId: candidate.id, studentName: candidate.name });
        }

        return { id: parent.id, results, linkedStudents };
    }

    /** Edits a parent's contact details, with email optional. */
    async updateParent(schoolId: number, parentId: number, input: { name?: string; email?: string | null; phone?: string }, studentScope: Record<string, unknown> = {}) {
        const parent = await prisma.parent.findFirst({
            where: { id: parentId, children: { some: { schoolId, ...studentScope } } },
        });
        if (!parent) throw new AppError("Parent not found", 404);

        const data: { name?: string; email?: string | null; phone?: string | null } = {};
        if (input.name?.trim()) data.name = input.name.trim();
        if (input.phone !== undefined) {
            if (!input.phone.trim()) throw new AppError("Phone number is required", 400);
            const normalizedPhone = normalizeParentPhone(input.phone);
            if (normalizedPhone.length < 7 || normalizedPhone.length > 15) {
                throw new AppError("Enter a valid phone number", 400);
            }
            const phoneParent = await findParentByPhone(normalizedPhone);
            if (phoneParent && phoneParent.id !== parent.id) {
                throw new AppError("Another parent account already uses this phone number", 409);
            }
            data.phone = normalizedPhone;
        }

        if (input.email !== undefined) {
            const normalizedEmail = input.email?.trim() ? normalizeEmail(input.email) : null;
            validateEmail(normalizedEmail);
            if (normalizedEmail !== parent.email) {
                if (normalizedEmail) {
                    const existing = await prisma.parent.findUnique({ where: { email: normalizedEmail } });
                    if (existing && existing.id !== parent.id) {
                        throw new AppError("Another parent account already uses this email", 409);
                    }
                }
                data.email = normalizedEmail;
            }
        }

        try {
            const updated = await prisma.parent.update({ where: { id: parent.id }, data });
            return { id: updated.id, name: updated.name, email: updated.email, phone: updated.phone, createdAt: updated.createdAt };
        } catch (error) {
            if (isUniqueViolationOn(error, "email")) {
                throw new AppError("Another parent account already uses this email", 409);
            }
            throw error;
        }
    }

    /** Unlinks one child from a parent's account. */
    async unlinkChild(schoolId: number, parentId: number, studentId: number, studentScope: Record<string, unknown> = {}) {
        const student = await prisma.student.findFirst({
            where: { id: studentId, schoolId, parentId, ...studentScope },
        });
        if (!student) throw new AppError("This student is not linked to that parent account", 404);

        await prisma.student.update({ where: { id: student.id }, data: { parentId: null } });
        return { studentId: student.id, unlinked: true };
    }

    async resetPassword(schoolId: number, parentId: number, studentScope: Record<string, unknown> = {}) {
        const parent = await prisma.parent.findFirst({
            where: { id: parentId, children: { some: { schoolId, ...studentScope } } },
        });
        if (!parent) throw new AppError("Parent not found", 404);

        const rawPassword = generatePassword();
        const hashed = await bcrypt.hash(rawPassword, 10);
        await prisma.parent.update({ where: { id: parent.id }, data: { password: hashed } });

        return { id: parent.id, password: rawPassword };
    }

    /** Every parent with at least one child in this school. */
    async list(
        schoolId: number,
        studentScope: Record<string, unknown> = {},
        opts: { page?: number; pageSize?: number; search?: string } = {},
    ) {
        const childScope = { schoolId, ...studentScope };
        const baseWhere = { children: { some: childScope } };
        const search = (opts.search ?? "").trim();
        const where = search
            ? {
                  ...baseWhere,
                  OR: [
                      { name: { contains: search } },
                      { phone: { contains: search } },
                      { email: { contains: search } },
                      {
                          children: {
                              some: {
                                  ...childScope,
                                  OR: [
                                      { name: { contains: search } },
                                      { surname: { contains: search } },
                                      { registrationNumber: { contains: search } },
                                  ],
                              },
                          },
                      },
                  ],
              }
            : baseWhere;

        const include = {
            children: {
                where: childScope,
                select: { id: true, name: true, surname: true, registrationNumber: true },
            },
        };
        const toRow = (p: {
            id: number;
            name: string;
            email: string | null;
            phone: string | null;
            createdAt: Date;
            children: { id: number; name: string; surname: string; registrationNumber: string }[];
        }) => ({
            id: p.id,
            name: p.name,
            email: p.email,
            phone: p.phone,
            createdAt: p.createdAt,
            children: p.children.map((c) => ({ id: c.id, name: `${c.name} ${c.surname}`, registrationNumber: c.registrationNumber })),
        });

        // No page param: the whole list in one array, exactly as before —
        // older portal builds and the PDF export both rely on this shape.
        if (opts.page === undefined) {
            const parents = await prisma.parent.findMany({ where, include, orderBy: { createdAt: "desc" } });
            return parents.map(toRow);
        }

        const page = Math.max(1, Math.floor(Number(opts.page)) || 1);
        const pageSize = Math.min(100, Math.max(1, Math.floor(Number(opts.pageSize)) || 20));

        const [parents, total, totalParents, smsReady, childrenLinked] = await Promise.all([
            prisma.parent.findMany({
                where,
                include,
                orderBy: { createdAt: "desc" },
                skip: (page - 1) * pageSize,
                take: pageSize,
            }),
            prisma.parent.count({ where }),
            prisma.parent.count({ where: baseWhere }),
            // The stat cards describe the whole school, so they ignore the search.
            prisma.parent.count({ where: { ...baseWhere, phone: { not: null } } }),
            prisma.student.count({ where: { ...childScope, parentId: { not: null } } }),
        ]);

        return {
            parents: parents.map(toRow),
            total,
            page,
            pageSize,
            stats: { totalParents, smsReady, childrenLinked },
        };
    }
}
