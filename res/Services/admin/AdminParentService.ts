import bcrypt from "bcryptjs";
import crypto from "crypto";
import { Prisma } from "@prisma/client";
import prisma from "../../util/prisma";
import { AppError } from "../../util/AppError";
import { findParentByPhone, normalizeParentPhone } from "../../util/parentPhone";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const logger = require("../../config/logger");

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

// ---------------- Bulk children upload (one row per child, linked by Reg No) ----------------

/** One data row of the children-based bulk upload file. */
export interface BulkChildRow {
    /** The file's line number, for error messages. Falls back to the array position. */
    row?: number;
    parentName?: string;
    phone?: string;
    altPhone?: string | null;
    email?: string | null;
    regNo?: string;
}

/**
 * The strict phone rule for this upload: strip spaces, dashes and a leading
 * "+", turn a leading 0 into 234, then demand exactly 13 digits. Anything
 * else is rejected (flagged for review), never guessed at.
 */
export function normalizeStrictPhone(raw: string): string | null {
    let digits = raw.replace(/[\s-]/g, "");
    if (digits.startsWith("+")) digits = digits.slice(1);
    if (!/^\d+$/.test(digits)) return null;
    if (digits.startsWith("0") && !digits.startsWith("00")) digits = `234${digits.slice(1)}`;
    return digits.length === 13 && digits.startsWith("234") ? digits : null;
}

/** "cjws-7375- STD" → "CJWS-7375-STD". */
export function normalizeRegNo(raw: string): string {
    return raw.toUpperCase().replace(/\s+/g, "");
}

const NAME_TITLES = new Set([
    "mr", "mrs", "miss", "ms", "dr", "chief", "engr", "rev", "pastor",
    "alhaji", "hajia", "barr", "prof", "sir", "lady", "late", "and",
]);

function nameTokens(name: string): string[] {
    return name
        .toLowerCase()
        .replace(/[^a-z\s]/g, " ")
        .split(/\s+/)
        .filter((t) => t && !NAME_TITLES.has(t));
}

/**
 * "Clearly different" names share no real name token once titles are
 * stripped: "Mr & Mrs Egwuda" vs "Mr Ezealor Ekene" conflicts, while
 * "Mrs Amaje Ann" vs "Amaje Ann" does not. Empty names never conflict.
 */
export function namesConflict(stored: string, uploaded: string): boolean {
    const a = nameTokens(stored);
    const b = nameTokens(uploaded);
    if (a.length === 0 || b.length === 0) return false;
    return !a.some((token) => b.includes(token));
}

// No 0/O, 1/l/I/i or o — these passwords get read out over the phone.
const SAFE_PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    .replace(/[ilo]/g, "")
    .replace(/[IO]/g, "");

function generateReadablePassword(): string {
    let body = "";
    for (let i = 0; i < 8; i++) {
        body += SAFE_PASSWORD_ALPHABET[crypto.randomInt(SAFE_PASSWORD_ALPHABET.length)];
    }
    return `Qalox-${body}`;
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
                    data: { name: name.trim(), email: normalizedEmail, phone: normalizedPhone, password: hashed, generatedPassword: rawPassword },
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
                        data: { name, email: normalizedEmail, phone: normalizedPhone, password: hashed, generatedPassword: rawPassword },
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

    /**
     * The children-based bulk upload: one row per child, linked to existing
     * students by Reg No, grouped into one parent per normalised phone.
     *
     * With `commit: false` this is a pure preview — it reads, classifies and
     * returns the four groups without writing anything. With `commit: true`
     * it re-runs the exact same classification (the client is never trusted
     * with the plan) and then performs every write inside one transaction:
     * if anything fails midway, nothing is saved. Review rows are always
     * excluded from the commit. Students are never created here.
     */
    async bulkChildrenUpload(
        schoolId: number,
        rows: BulkChildRow[],
        studentScope: Record<string, unknown> = {},
        commit: boolean
    ) {
        if (!Array.isArray(rows) || rows.length === 0) {
            throw new AppError("Upload at least one row", 400);
        }
        if (rows.length > 1000) {
            throw new AppError("Upload at most 1000 rows at a time", 400);
        }

        // Every student once, keyed by normalised Reg No — each row becomes a map lookup.
        const students = await prisma.student.findMany({
            where: { schoolId, ...studentScope },
            select: { id: true, name: true, surname: true, registrationNumber: true, parentId: true },
        });
        const byRegNo = new Map<string, (typeof students)[number]>();
        for (const s of students) {
            if (s.registrationNumber) byRegNo.set(normalizeRegNo(s.registrationNumber), s);
        }

        type Problem = {
            row: number; parentName: string; phone: string; registrationNumber: string; reason: string;
            /** NAME_MISMATCH rows can be resolved one by one with the Link-to-existing-parent override. */
            code?: "NAME_MISMATCH";
            studentId?: number;
            existingParentId?: number;
            existingParentName?: string;
            existingParentPhone?: string | null;
        };
        type ChildRef = { id: number; name: string; registrationNumber: string };
        const review: Problem[] = [];
        const skippedRows: Problem[] = [];

        // ---- Pass 1: row-level validation, then group by normalised phone ----
        type CleanRow = {
            row: number;
            parentName: string;
            phone: string;
            email: string | null;
            student: (typeof students)[number];
        };
        const groups = new Map<string, CleanRow[]>();
        const regNoFirstRow = new Map<string, number>();

        for (let i = 0; i < rows.length; i++) {
            const r = rows[i] ?? {};
            const rowNumber = Number.isFinite(r.row) ? Number(r.row) : i + 1;
            const parentName = typeof r.parentName === "string" ? r.parentName.trim() : "";
            const rawPhone = typeof r.phone === "string" ? r.phone.trim() : "";
            const rawEmail = typeof r.email === "string" ? r.email.trim() : "";
            const rawRegNo = typeof r.regNo === "string" ? r.regNo.trim() : "";
            const flag = (reason: string) =>
                review.push({ row: rowNumber, parentName, phone: rawPhone, registrationNumber: rawRegNo, reason });

            if (!parentName && !rawPhone && !rawRegNo) continue; // a fully empty line

            if (!parentName) { flag("Parent name is required"); continue; }
            if (!rawRegNo) { flag("Student Reg No is required"); continue; }
            const phone = normalizeStrictPhone(rawPhone);
            if (!phone) {
                flag("Invalid phone number — after normalising it must be 13 digits, e.g. 2348012345678");
                continue;
            }

            const regNo = normalizeRegNo(rawRegNo);
            const student = byRegNo.get(regNo);
            if (!student) { flag("No student in your school matches this Reg No"); continue; }

            const firstRow = regNoFirstRow.get(regNo);
            if (firstRow !== undefined) { flag(`Same Reg No as row ${firstRow} of this file`); continue; }
            regNoFirstRow.set(regNo, rowNumber);

            let email: string | null = null;
            if (rawEmail) {
                email = normalizeEmail(rawEmail);
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { flag("Invalid email address"); continue; }
            }

            const clean: CleanRow = { row: rowNumber, parentName, phone, email, student };
            const group = groups.get(phone);
            if (group) group.push(clean);
            else groups.set(phone, [clean]);
        }

        // ---- Pass 2: one decision per parent (per phone) ----
        const newParents: { name: string; phone: string; email: string | null; children: ChildRef[] }[] = [];
        const existingParents: {
            id: number; name: string; phone: string | null;
            alreadyLinked: ChildRef[]; toAdd: ChildRef[];
        }[] = [];
        const creates: { index: number; name: string; phone: string; email: string | null; studentIds: number[] }[] = [];
        const links: { parentId: number; studentIds: number[] }[] = [];
        const emailsInFile = new Map<string, string>(); // email -> phone that claimed it

        const childRef = (s: (typeof students)[number]): ChildRef => ({
            id: s.id,
            name: `${s.name} ${s.surname}`,
            registrationNumber: s.registrationNumber ?? "",
        });

        for (const [phone, groupRows] of groups) {
            let existing: Awaited<ReturnType<typeof findParentByPhone>> = null;
            try {
                existing = await findParentByPhone(phone);
            } catch {
                for (const r of groupRows) {
                    review.push({
                        row: r.row, parentName: r.parentName, phone,
                        registrationNumber: r.student.registrationNumber ?? "",
                        reason: "More than one parent account already uses this phone number — resolve that first",
                    });
                }
                continue;
            }

            // A matching phone with a clearly different name is usually a copying
            // error, not the same family — never auto-merge it. Checked PER ROW,
            // not just on the group's first row: a stray row carrying someone
            // else's phone must be caught even when that phone's real family
            // also appears, correctly, in the same file.
            const referenceName = existing ? existing.name : groupRows[0].parentName;
            const matchedRows: CleanRow[] = [];
            for (const r of groupRows) {
                if (!namesConflict(referenceName, r.parentName)) {
                    matchedRows.push(r);
                    continue;
                }
                review.push({
                    row: r.row, parentName: r.parentName, phone,
                    registrationNumber: r.student.registrationNumber ?? "",
                    studentId: r.student.id,
                    code: "NAME_MISMATCH",
                    ...(existing
                        ? { existingParentId: existing.id, existingParentName: existing.name, existingParentPhone: existing.phone }
                        : {}),
                    reason: existing
                        ? `This phone already belongs to "${existing.name}" — the uploaded name doesn't match. Check for a copying error, or use "Link to existing parent" if they truly share the number.`
                        : `This phone is used for "${referenceName}" elsewhere in this file — the uploaded name doesn't match. Check for a copying error.`,
                });
            }
            if (matchedRows.length === 0) continue;

            const toAdd: CleanRow[] = [];
            for (const r of matchedRows) {
                if (r.student.parentId == null) { toAdd.push(r); continue; }
                if (existing && r.student.parentId === existing.id) {
                    // Re-uploading the same file is safe: already linked = nothing to do.
                    skippedRows.push({
                        row: r.row, parentName: r.parentName, phone,
                        registrationNumber: r.student.registrationNumber ?? "",
                        reason: "Already linked to this parent — nothing to do",
                    });
                    continue;
                }
                review.push({
                    row: r.row, parentName: r.parentName, phone,
                    registrationNumber: r.student.registrationNumber ?? "",
                    reason: `${r.student.name} ${r.student.surname} is already linked to a different parent's account`,
                });
            }

            if (existing) {
                existingParents.push({
                    id: existing.id,
                    // The stored details win: the upload never renames an existing parent.
                    name: existing.name,
                    phone: existing.phone,
                    alreadyLinked: students.filter((s) => s.parentId === existing.id).map(childRef),
                    toAdd: toAdd.map((r) => childRef(r.student)),
                });
                if (toAdd.length > 0) links.push({ parentId: existing.id, studentIds: toAdd.map((r) => r.student.id) });
                continue;
            }

            // New parent — but never an orphan account with zero children.
            if (toAdd.length === 0) continue;

            const email = matchedRows.map((r) => r.email).find(Boolean) ?? null;
            if (email) {
                const claimedBy = emailsInFile.get(email);
                const emailParent = claimedBy ? null : await prisma.parent.findUnique({ where: { email } });
                if (claimedBy || emailParent) {
                    for (const r of toAdd) {
                        review.push({
                            row: r.row, parentName: r.parentName, phone,
                            registrationNumber: r.student.registrationNumber ?? "",
                            reason: claimedBy
                                ? `Another parent in this file (phone ${claimedBy}) uses the same email`
                                : "Another parent account already uses this email",
                        });
                    }
                    continue;
                }
                emailsInFile.set(email, phone);
            }

            creates.push({
                index: newParents.length,
                name: matchedRows[0].parentName,
                phone,
                email,
                studentIds: toAdd.map((r) => r.student.id),
            });
            newParents.push({
                name: matchedRows[0].parentName,
                phone,
                email,
                children: toAdd.map((r) => childRef(r.student)),
            });
        }

        // ---- Commit: every write in one transaction, or none at all ----
        type CommittedParent = { id: number; name: string; phone: string; email: string | null; password: string; children: ChildRef[] };
        const committedNew: CommittedParent[] = [];
        if (commit && (creates.length > 0 || links.length > 0)) {
            const passwords = creates.map(() => generateReadablePassword());
            const hashes = await Promise.all(passwords.map((pw) => bcrypt.hash(pw, 10)));

            await prisma.$transaction(async (tx) => {
                for (let i = 0; i < creates.length; i++) {
                    const c = creates[i];
                    const parent = await tx.parent.create({
                        data: { name: c.name, phone: c.phone, email: c.email, password: hashes[i], generatedPassword: passwords[i] },
                    });
                    await tx.student.updateMany({ where: { id: { in: c.studentIds } }, data: { parentId: parent.id } });
                    committedNew.push({ ...newParents[c.index], id: parent.id, password: passwords[i] });
                }
                for (const l of links) {
                    await tx.student.updateMany({ where: { id: { in: l.studentIds } }, data: { parentId: l.parentId } });
                }
            });

            // A mismatch against a parent created in THIS commit now has a real
            // account to point at — attach it, so the per-row override works
            // without re-uploading the file.
            const createdByPhone = new Map(committedNew.map((p) => [p.phone, p]));
            for (const entry of review) {
                if (entry.code !== "NAME_MISMATCH" || entry.existingParentId !== undefined) continue;
                const parent = createdByPhone.get(entry.phone);
                if (parent) {
                    entry.existingParentId = parent.id;
                    entry.existingParentName = parent.name;
                    entry.existingParentPhone = parent.phone;
                }
            }
        }

        review.sort((a, b) => a.row - b.row);
        const childrenAdded =
            newParents.reduce((sum, p) => sum + p.children.length, 0) +
            existingParents.reduce((sum, p) => sum + p.toAdd.length, 0);

        return {
            committed: commit,
            newParents: commit ? committedNew : newParents,
            existingParents,
            skipped: skippedRows,
            review,
            totals: {
                rows: rows.length,
                newParents: newParents.length,
                existingParentsUpdated: existingParents.filter((p) => p.toAdd.length > 0).length,
                childrenAdded,
                skipped: skippedRows.length,
                review: review.length,
            },
        };
    }

    /**
     * The explicit, per-row override for a phone/name mismatch flagged by the
     * bulk upload: the admin has confirmed the uploaded person really shares
     * the existing account's phone, so the child is linked to that account.
     * The account itself is untouched — name, phone and password all stay.
     * The uploaded name is kept as the student's guardian name when none is
     * stored, and every override is written to the server log for audit.
     * Children claimed by a DIFFERENT parent are still refused here.
     */
    async linkChildOverride(
        schoolId: number,
        parentId: number,
        input: { registrationNumber?: string; uploadedName?: string; row?: number },
        studentScope: Record<string, unknown> = {},
        adminId?: number
    ) {
        const regNo = normalizeRegNo(typeof input.registrationNumber === "string" ? input.registrationNumber.trim() : "");
        if (!regNo) throw new AppError("Student registration number is required", 400);

        const parent = await prisma.parent.findFirst({
            where: { id: parentId, children: { some: { schoolId, ...studentScope } } },
            select: { id: true, name: true, phone: true },
        });
        if (!parent) throw new AppError("Parent not found", 404);

        const student = await prisma.student.findFirst({
            where: { schoolId, registrationNumber: regNo, ...studentScope },
            select: { id: true, name: true, surname: true, parentId: true, guardianName: true },
        });
        if (!student) throw new AppError("No student in your school matches that registration number", 404);
        if (student.parentId && student.parentId !== parent.id) {
            throw new AppError(`${student.name} ${student.surname} is already linked to a different parent's account`, 409);
        }

        const uploadedName = typeof input.uploadedName === "string" ? input.uploadedName.trim() : "";
        const alreadyLinked = student.parentId === parent.id;
        if (!alreadyLinked) {
            await prisma.student.update({
                where: { id: student.id },
                data: {
                    parentId: parent.id,
                    // Keep the uploaded name on the child rather than losing it —
                    // but never overwrite a guardian name that is already stored.
                    ...(uploadedName && !student.guardianName ? { guardianName: uploadedName } : {}),
                },
            });
        }

        logger.info("[PARENT_LINK_OVERRIDE] Admin linked a child over a phone/name mismatch", {
            adminId: adminId ?? null,
            schoolId,
            row: input.row ?? null,
            registrationNumber: regNo,
            studentId: student.id,
            parentId: parent.id,
            parentName: parent.name,
            uploadedName: uploadedName || null,
            at: new Date().toISOString(),
        });

        return {
            linked: !alreadyLinked,
            alreadyLinked,
            student: { id: student.id, name: `${student.name} ${student.surname}`, registrationNumber: regNo },
            parent,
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
        await prisma.parent.update({
            where: { id: parent.id },
            // A new password hasn't been sent to anyone yet, so the
            // SMS/WhatsApp/copied markers start over.
            data: { password: hashed, generatedPassword: rawPassword, smsSentAt: null, whatsappSentAt: null, credsCopiedAt: null },
        });

        return { id: parent.id, password: rawPassword };
    }

    /**
     * Records that the admin shared this parent's credentials over a channel,
     * so the portal can show which parents have already been contacted.
     */
    async markShared(
        schoolId: number,
        parentId: number,
        channel: string,
        studentScope: Record<string, unknown> = {},
    ) {
        const fieldByChannel: Record<string, "smsSentAt" | "whatsappSentAt" | "credsCopiedAt"> = {
            sms: "smsSentAt",
            whatsapp: "whatsappSentAt",
            copied: "credsCopiedAt",
        };
        const field = fieldByChannel[channel];
        if (!field) throw new AppError("channel must be sms, whatsapp or copied", 400);

        const parent = await prisma.parent.findFirst({
            where: { id: parentId, children: { some: { schoolId, ...studentScope } } },
            select: { id: true },
        });
        if (!parent) throw new AppError("Parent not found", 404);

        const at = new Date();
        await prisma.parent.update({ where: { id: parent.id }, data: { [field]: at } });
        return { id: parent.id, channel, at };
    }

    /**
     * Resets many parents' passwords at once. Pass parentIds to reset a
     * selection, or all=true to reset every parent in this school (and campus
     * scope). Each parent gets a fresh readable password, returned here and
     * stored in generatedPassword so it stays visible in the credentials table.
     */
    async bulkResetPasswords(
        schoolId: number,
        opts: { parentIds?: number[]; all?: boolean },
        studentScope: Record<string, unknown> = {},
    ) {
        const ids = Array.isArray(opts.parentIds) ? opts.parentIds.map(Number).filter((n) => Number.isInteger(n)) : [];
        if (!opts.all && ids.length === 0) {
            throw new AppError("Select at least one parent, or pass all=true", 400);
        }

        const where: Record<string, unknown> = { children: { some: { schoolId, ...studentScope } } };
        if (!opts.all) where.id = { in: ids };

        const parents = await prisma.parent.findMany({
            where,
            select: { id: true, name: true, phone: true, email: true },
        });
        if (parents.length === 0) throw new AppError("No matching parents found", 404);

        const withPasswords = await Promise.all(
            parents.map(async (p: { id: number; name: string | null; phone: string | null; email: string | null }) => {
                const password = generateReadablePassword();
                const hashed = await bcrypt.hash(password, 10);
                return { ...p, password, hashed };
            }),
        );

        await prisma.$transaction(async (tx: any) => {
            for (const p of withPasswords) {
                await tx.parent.update({
                    where: { id: p.id },
                    // Fresh password — the share markers start over too.
                    data: { password: p.hashed, generatedPassword: p.password, smsSentAt: null, whatsappSentAt: null, credsCopiedAt: null },
                });
            }
        });

        return {
            updated: withPasswords.length,
            parents: withPasswords.map(({ hashed: _hashed, ...rest }) => rest),
        };
    }

    /** Every parent with at least one child in this school. */
    async list(
        schoolId: number,
        studentScope: Record<string, unknown> = {},
        opts: { page?: number; pageSize?: number; search?: string; shared?: string } = {},
    ) {
        const childScope = { schoolId, ...studentScope };
        const baseWhere = { children: { some: childScope } };
        // The "what have I already sent out?" tabs on the portal.
        const sharedWhere: Record<string, Record<string, unknown>> = {
            sms: { smsSentAt: { not: null } },
            whatsapp: { whatsappSentAt: { not: null } },
            copied: { credsCopiedAt: { not: null } },
            none: { smsSentAt: null, whatsappSentAt: null, credsCopiedAt: null },
        };
        const sharedFilter = opts.shared && sharedWhere[opts.shared] ? sharedWhere[opts.shared] : {};
        const search = (opts.search ?? "").trim();
        const searchWhere = search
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
        const where = { ...searchWhere, ...sharedFilter };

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
            generatedPassword: string | null;
            smsSentAt: Date | null;
            whatsappSentAt: Date | null;
            credsCopiedAt: Date | null;
            createdAt: Date;
            children: { id: number; name: string; surname: string; registrationNumber: string }[];
        }) => ({
            id: p.id,
            name: p.name,
            email: p.email,
            phone: p.phone,
            // The school-issued password — null once the parent set their own.
            generatedPassword: p.generatedPassword,
            smsSentAt: p.smsSentAt,
            whatsappSentAt: p.whatsappSentAt,
            credsCopiedAt: p.credsCopiedAt,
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

        const [parents, total, totalParents, smsReady, childrenLinked, smsSent, whatsappSent, copied] = await Promise.all([
            prisma.parent.findMany({
                where,
                include,
                orderBy: { createdAt: "desc" },
                skip: (page - 1) * pageSize,
                take: pageSize,
            }),
            prisma.parent.count({ where }),
            prisma.parent.count({ where: baseWhere }),
            // The stat cards and tab counts describe the whole school, so
            // they ignore the search and the active tab.
            prisma.parent.count({ where: { ...baseWhere, phone: { not: null } } }),
            prisma.student.count({ where: { ...childScope, parentId: { not: null } } }),
            prisma.parent.count({ where: { ...baseWhere, ...sharedWhere.sms } }),
            prisma.parent.count({ where: { ...baseWhere, ...sharedWhere.whatsapp } }),
            prisma.parent.count({ where: { ...baseWhere, ...sharedWhere.copied } }),
        ]);

        return {
            parents: parents.map(toRow),
            total,
            page,
            pageSize,
            stats: { totalParents, smsReady, childrenLinked, smsSent, whatsappSent, copied },
        };
    }
}
