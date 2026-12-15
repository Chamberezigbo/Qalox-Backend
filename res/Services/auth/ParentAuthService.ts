import bcrypt from "bcryptjs";
import prisma from "../../util/prisma";
import { signParentToken } from "../../util/jwt";
import { AppError } from "../../util/AppError";
import { logLoginEvent } from "../../util/logLoginEvent";
import { findParentByPhone, normalizeParentPhone } from "../../util/parentPhone";

export class ParentAuthService {
    async login(data: { phone: string; password: string }, req?: import("express").Request) {
        const { phone, password } = data;
        const normalizedPhone = normalizeParentPhone(phone);
        const parentMatch = await findParentByPhone(normalizedPhone);
        if (!parentMatch) throw new AppError("Invalid phone number or password", 401);

        const parent = await prisma.parent.findUnique({ where: { id: parentMatch.id } });
        if (!parent) throw new AppError("Invalid phone number or password", 401);

        const valid = await bcrypt.compare(password, parent.password);
        if (!valid) throw new AppError("Invalid phone number or password", 401);

        const token = signParentToken({ parentId: parent.id, role: "parent" });

        await logLoginEvent({ actorType: "parent", actorId: parent.id, schoolId: undefined, req });

        return { token, parent: { id: parent.id, email: parent.email, phone: parent.phone, name: parent.name } };
    }

    /** Links a child to this parent account by verifying the submitted contact
     * matches the student's existing guardianEmail or guardianNumber. */
    async linkChild(data: { parentId: number; admissionNo: string; contact: string }) {
        const { parentId, admissionNo, contact } = data;

        const student = await prisma.student.findUnique({ where: { registrationNumber: admissionNo } });
        if (!student) throw new AppError("No student found with that admission number", 404);

        const normalizedContact = contact.trim().toLowerCase();
        const matchesEmail = student.guardianEmail?.trim().toLowerCase() === normalizedContact;
        const normalizedContactPhone = normalizeParentPhone(contact);
        const matchesPhone =
            /^[+\d\s().-]+$/.test(contact.trim()) &&
            normalizedContactPhone.length >= 7 &&
            normalizedContactPhone.length <= 15 &&
            normalizeParentPhone(student.guardianNumber ?? "") === normalizedContactPhone;

        if (!matchesEmail && !matchesPhone) {
            throw new AppError("The contact provided doesn't match our records for this student", 400);
        }

        if (student.parentId && student.parentId !== parentId) {
            throw new AppError("This student is already linked to another parent account", 409);
        }

        const updated = await prisma.student.update({
            where: { id: student.id },
            data: { parentId },
        });

        return { id: updated.id, name: updated.name, surname: updated.surname, registrationNumber: updated.registrationNumber };
    }
}
