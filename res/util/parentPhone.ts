import type { Parent } from "@prisma/client";
import prisma from "./prisma";
import { AppError } from "./AppError";

export function normalizeParentPhone(phone: string) {
    let digits = phone.replace(/\D/g, "");
    if (digits.startsWith("00")) digits = digits.slice(2);
    if (digits.startsWith("0")) digits = `234${digits.slice(1)}`;
    return digits;
}

export async function findParentByPhone(phone: string): Promise<Pick<Parent, "id" | "email" | "phone" | "name" | "createdAt"> | null> {
    const normalizedPhone = normalizeParentPhone(phone);
    if (normalizedPhone.length < 7 || normalizedPhone.length > 15) {
        throw new AppError("Enter a valid phone number", 400);
    }

    const candidates = await prisma.parent.findMany({
        where: { phone: { contains: normalizedPhone.slice(-4) } },
        select: { id: true, phone: true },
    });
    const matches = candidates.filter(
        (candidate) => candidate.phone && normalizeParentPhone(candidate.phone) === normalizedPhone,
    );

    if (matches.length > 1) {
        throw new AppError("Multiple parent accounts use this phone number. Contact the school administrator.", 409);
    }
    if (matches.length === 0) return null;

    return prisma.parent.findUnique({
        where: { id: matches[0].id },
        select: { id: true, email: true, phone: true, name: true, createdAt: true },
    });
}
