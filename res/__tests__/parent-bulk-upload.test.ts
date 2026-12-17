export {};

jest.mock("../util/prisma", () => ({
    parent: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
    },
    student: {
        findMany: jest.fn(),
        update: jest.fn(),
    },
}));
jest.mock("bcryptjs", () => ({
    __esModule: true,
    default: { compare: jest.fn(), hash: jest.fn() },
}));

import bcrypt from "bcryptjs";
import prisma from "../util/prisma";
import { AdminParentService } from "../Services/admin/AdminParentService";

const db = prisma as unknown as {
    parent: { findMany: jest.Mock; findUnique: jest.Mock; create: jest.Mock; update: jest.Mock };
    student: { findMany: jest.Mock; update: jest.Mock };
};
const hash = bcrypt.hash as jest.Mock;

const service = new AdminParentService();
const SCHOOL = 5;

/** A student row as the service selects it, with the guardian phone that identifies the parent. */
const student = (id: number, guardianNumber: string, over: object = {}) => ({
    id,
    name: `Child${id}`,
    surname: "Test",
    registrationNumber: `REG-${id}`,
    parentId: null,
    guardianNumber,
    ...over,
});

beforeEach(() => {
    jest.clearAllMocks();
    hash.mockResolvedValue("hashed-pw");
    db.student.findMany.mockResolvedValue([]);
    db.parent.findMany.mockResolvedValue([]); // findParentByPhone: no existing account
    db.parent.findUnique.mockResolvedValue(null);
    db.student.update.mockResolvedValue({});
});

describe("AdminParentService.bulkCreateParents", () => {
    it("creates an account per row, generates a password, and links children by the student's Parent Phone", async () => {
        // 0801… on the student record and +234 801… in the file are the same number.
        db.student.findMany.mockResolvedValue([
            student(1, "08012345678"),
            student(2, "0801 234 5678"),
            student(3, "08099999999"), // someone else's child
        ]);
        db.parent.create.mockResolvedValue({ id: 70, name: "Mrs A", email: null, phone: "2348012345678" });

        const result = await service.bulkCreateParents(SCHOOL, [{ name: "Mrs A", phone: "+234 801 234 5678" }]);

        expect(result.totals).toEqual({ rows: 1, created: 1, linkedToExisting: 0, skipped: 0 });
        expect(result.created[0].password).toMatch(/^Qalox@/);
        expect(hash).toHaveBeenCalledWith(result.created[0].password, 10);
        expect(db.parent.create).toHaveBeenCalledWith({
            data: {
                name: "Mrs A",
                email: null,
                phone: "2348012345678",
                password: "hashed-pw",
                generatedPassword: expect.stringMatching(/^Qalox@/),
            },
        });
        expect(result.created[0].children.map((c) => c.id)).toEqual([1, 2]);
        expect(db.student.update).toHaveBeenCalledTimes(2);
        expect(db.student.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { parentId: 70 } });
    });

    it("links the children to an existing account instead of creating a duplicate, with no new password", async () => {
        db.student.findMany.mockResolvedValue([
            student(1, "08012345678"),
            student(2, "08012345678", { parentId: 9 }), // already linked to this parent
        ]);
        db.parent.findMany.mockResolvedValue([{ id: 9, phone: "2348012345678" }]);
        db.parent.findUnique.mockResolvedValue({ id: 9, name: "Mrs A", email: null, phone: "2348012345678", createdAt: new Date(0) });

        const result = await service.bulkCreateParents(SCHOOL, [{ name: "Mrs A", phone: "08012345678" }]);

        expect(result.totals).toEqual({ rows: 1, created: 0, linkedToExisting: 1, skipped: 0 });
        expect(db.parent.create).not.toHaveBeenCalled();
        expect(result.linkedToExisting[0].newlyLinked.map((c) => c.id)).toEqual([1]);
    });

    it("never creates an orphan account: a row matching no student is skipped with a reason", async () => {
        const result = await service.bulkCreateParents(SCHOOL, [{ name: "Mr B", phone: "08011112222" }]);

        expect(result.totals.skipped).toBe(1);
        expect(result.skipped[0].reason).toContain("No student's Parent Phone matches");
        expect(db.parent.create).not.toHaveBeenCalled();
    });

    it("skips a row whose children are all claimed by another parent, saying so", async () => {
        db.student.findMany.mockResolvedValue([student(1, "08012345678", { parentId: 44 })]);

        const result = await service.bulkCreateParents(SCHOOL, [{ name: "Mrs A", phone: "08012345678" }]);

        expect(result.skipped[0].reason).toContain("already linked to another parent");
        expect(db.parent.create).not.toHaveBeenCalled();
    });

    it("keeps processing the batch when single rows are bad, and names each row's problem", async () => {
        db.student.findMany.mockResolvedValue([student(1, "08012345678")]);
        db.parent.create.mockResolvedValue({ id: 70, name: "Mrs A", email: null, phone: "2348012345678" });

        const result = await service.bulkCreateParents(SCHOOL, [
            { name: "", phone: "08000000000" }, // no name
            { name: "Mr C", phone: "12" }, // invalid phone
            { name: "Mr D", phone: "08055555555", email: "not-an-email" }, // bad email
            { name: "Mrs A", phone: "08012345678" }, // the one good row
        ]);

        expect(result.totals).toEqual({ rows: 4, created: 1, linkedToExisting: 0, skipped: 3 });
        expect(result.skipped.map((s) => s.row)).toEqual([1, 2, 3]);
        expect(result.skipped[0].reason).toBe("Name and phone number are required");
        expect(result.skipped[1].reason).toBe("Enter a valid phone number");
        expect(result.skipped[2].reason).toBe("Enter a valid email address or leave it blank");
    });

    it("skips the second row that repeats a phone number, pointing at the first", async () => {
        db.student.findMany.mockResolvedValue([student(1, "08012345678")]);
        db.parent.create.mockResolvedValue({ id: 70, name: "Mrs A", email: null, phone: "2348012345678" });

        const result = await service.bulkCreateParents(SCHOOL, [
            { name: "Mrs A", phone: "08012345678" },
            { name: "Mrs A again", phone: "+2348012345678" },
        ]);

        expect(result.totals.created).toBe(1);
        expect(result.skipped[0].reason).toBe("Same phone number as row 1 of this file");
    });

    it("skips a row whose email already belongs to a different account", async () => {
        db.student.findMany.mockResolvedValue([student(1, "08012345678")]);
        db.parent.findUnique.mockResolvedValue({ id: 99, email: "taken@x.com", phone: "2348077777777" });

        const result = await service.bulkCreateParents(SCHOOL, [
            { name: "Mrs A", phone: "08012345678", email: "taken@x.com" },
        ]);

        expect(result.skipped[0].reason).toBe("Another parent account already uses this email");
        expect(db.parent.create).not.toHaveBeenCalled();
    });

    it("refuses an empty upload and one over 500 rows", async () => {
        await expect(service.bulkCreateParents(SCHOOL, [])).rejects.toThrow("Upload at least one parent row");
        const tooMany = Array.from({ length: 501 }, (_, i) => ({ name: `P${i}`, phone: `0801${String(i).padStart(7, "0")}` }));
        await expect(service.bulkCreateParents(SCHOOL, tooMany)).rejects.toThrow("Upload at most 500 parents at a time");
    });
});
