export {};

jest.mock("../util/prisma", () => {
    const tx = {
        parent: { create: jest.fn(), update: jest.fn() },
        student: { updateMany: jest.fn() },
    };
    return {
        parent: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn() },
        student: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
        $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
        __tx: tx,
    };
});
jest.mock("bcryptjs", () => ({
    __esModule: true,
    default: { compare: jest.fn(), hash: jest.fn() },
}));
jest.mock("../config/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import bcrypt from "bcryptjs";
import prisma from "../util/prisma";
import { AdminParentService } from "../Services/admin/AdminParentService";

const db = prisma as unknown as {
    parent: { findMany: jest.Mock; findUnique: jest.Mock; findFirst: jest.Mock; create: jest.Mock };
    student: { findMany: jest.Mock; findFirst: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
    $transaction: jest.Mock;
    __tx: { parent: { create: jest.Mock; update: jest.Mock }; student: { updateMany: jest.Mock } };
};
const hash = bcrypt.hash as jest.Mock;

const service = new AdminParentService();
const SCHOOL = 5;

const student = (id: number, regNo: string, over: object = {}) => ({
    id,
    name: `Child${id}`,
    surname: "Test",
    registrationNumber: regNo,
    parentId: null,
    ...over,
});

/** An existing parent account the phone lookup will find. */
const existingParent = (id: number, name: string, phone: string) => {
    db.parent.findMany.mockResolvedValue([{ id, phone }]);
    db.parent.findUnique.mockImplementation(async (args: { where: { id?: number; email?: string } }) =>
        args.where.id === id ? { id, name, email: null, phone, createdAt: new Date(0) } : null,
    );
};

beforeEach(() => {
    jest.clearAllMocks();
    hash.mockResolvedValue("hashed-pw");
    db.student.findMany.mockResolvedValue([]);
    db.parent.findMany.mockResolvedValue([]); // findParentByPhone: no existing account
    db.parent.findUnique.mockResolvedValue(null);
    db.__tx.parent.create.mockResolvedValue({ id: 70 });
    db.__tx.student.updateMany.mockResolvedValue({ count: 1 });
});

describe("bulkChildrenUpload — existing parents", () => {
    it("adds 4 children to the existing Mrs Amaje Ann without creating an account or touching her password", async () => {
        db.student.findMany.mockResolvedValue([
            student(1, "CJWS-0001-STD"),
            student(2, "CJWS-0002-STD"),
            student(3, "CJWS-0003-STD"),
            student(4, "CJWS-0004-STD"),
            student(5, "CJWS-0005-STD", { parentId: 9 }), // the child she already had
        ]);
        existingParent(9, "Mrs Amaje Ann", "2347030581103");

        const rows = ["CJWS-0001-STD", "CJWS-0002-STD", "CJWS-0003-STD", "CJWS-0004-STD"].map((regNo, i) => ({
            row: i + 2,
            parentName: "Mrs Amaje Ann",
            phone: "07030581103",
            regNo,
        }));
        const result = await service.bulkChildrenUpload(SCHOOL, rows, {}, true);

        expect(db.__tx.parent.create).not.toHaveBeenCalled();
        expect(db.__tx.student.updateMany).toHaveBeenCalledWith({
            where: { id: { in: [1, 2, 3, 4] } },
            data: { parentId: 9 },
        });
        expect(result.newParents).toEqual([]);
        expect(result.existingParents[0].name).toBe("Mrs Amaje Ann");
        expect(result.existingParents[0].toAdd).toHaveLength(4);
        expect(result.existingParents[0].alreadyLinked.map((c) => c.id)).toEqual([5]);
        expect(result.totals).toMatchObject({ newParents: 0, existingParentsUpdated: 1, childrenAdded: 4, review: 0 });
    });

    it("treats a re-upload of the same file as all Skipped and writes nothing", async () => {
        db.student.findMany.mockResolvedValue([
            student(1, "CJWS-0001-STD", { parentId: 9 }),
            student(2, "CJWS-0002-STD", { parentId: 9 }),
        ]);
        existingParent(9, "Mrs Amaje Ann", "2347030581103");

        const rows = ["CJWS-0001-STD", "CJWS-0002-STD"].map((regNo) => ({
            parentName: "Mrs Amaje Ann",
            phone: "07030581103",
            regNo,
        }));
        const result = await service.bulkChildrenUpload(SCHOOL, rows, {}, true);

        expect(db.$transaction).not.toHaveBeenCalled();
        expect(result.skipped).toHaveLength(2);
        expect(result.skipped[0].reason).toContain("nothing to do");
        expect(result.totals.childrenAdded).toBe(0);
    });

    it("sends a phone match with a clearly different name to review instead of merging", async () => {
        db.student.findMany.mockResolvedValue([student(1, "CJWS-0001-STD")]);
        existingParent(9, "Mr Ezealor Ekene", "2348033770775");

        const result = await service.bulkChildrenUpload(
            SCHOOL,
            [{ row: 2, parentName: "Mr & Mrs Egwuda", phone: "08033770775", regNo: "CJWS-0001-STD" }],
            {},
            true,
        );

        expect(result.review).toHaveLength(1);
        expect(result.review[0].reason).toContain('"Mr Ezealor Ekene"');
        expect(db.$transaction).not.toHaveBeenCalled();
    });
});

describe("bulkChildrenUpload — new parents", () => {
    it("creates one account with 3 children and one safe password, from 3 differently-written phones", async () => {
        db.student.findMany.mockResolvedValue([
            student(1, "CJWS-0001-STD"),
            student(2, "CJWS-0002-STD"),
            student(3, "CJWS-0003-STD"),
        ]);
        db.__tx.parent.create.mockResolvedValue({ id: 70 });

        // The same number written three ways must land in ONE group.
        const phones = ["0803 377 0775", "08033770775", "+2348033770775"];
        const rows = phones.map((phone, i) => ({
            row: i + 2,
            parentName: "Mr & Mrs Onyechesi",
            phone,
            regNo: `CJWS-000${i + 1}-STD`,
        }));
        const result = await service.bulkChildrenUpload(SCHOOL, rows, {}, true);

        expect(db.__tx.parent.create).toHaveBeenCalledTimes(1);
        expect(db.__tx.parent.create).toHaveBeenCalledWith({
            data: {
                name: "Mr & Mrs Onyechesi",
                phone: "2348033770775",
                email: null,
                password: "hashed-pw",
                // Kept readable for the admin until the parent changes it.
                generatedPassword: expect.stringMatching(/^Qalox-/),
            },
        });
        expect(db.__tx.student.updateMany).toHaveBeenCalledWith({
            where: { id: { in: [1, 2, 3] } },
            data: { parentId: 70 },
        });
        const created = result.newParents[0] as unknown as { password: string; children: unknown[] };
        expect(created.children).toHaveLength(3);
        // 8+ random characters, none of the look-alikes 0/O/1/l/I/i/o.
        expect(created.password).toMatch(/^Qalox-[a-zA-Z2-9]{8}$/);
        expect(created.password.slice(6)).not.toMatch(/[01OIlio]/);
        expect(hash).toHaveBeenCalledWith(created.password, 10);
    });

    it("preview (commit=false) classifies everything but writes nothing and shows no password", async () => {
        db.student.findMany.mockResolvedValue([student(1, "CJWS-0001-STD")]);

        const result = await service.bulkChildrenUpload(
            SCHOOL,
            [{ parentName: "Mrs New", phone: "08033770775", regNo: "CJWS-0001-STD" }],
            {},
            false,
        );

        expect(db.$transaction).not.toHaveBeenCalled();
        expect(result.newParents).toHaveLength(1);
        expect((result.newParents[0] as { password?: string }).password).toBeUndefined();
        expect(result.totals.newParents).toBe(1);
    });

    it("matches Reg Nos case- and space-insensitively, and never creates students", async () => {
        db.student.findMany.mockResolvedValue([student(1, "CJWS-7375-STD")]);

        const result = await service.bulkChildrenUpload(
            SCHOOL,
            [{ parentName: "Mrs New", phone: "08033770775", regNo: "cjws-7375- STD" }],
            {},
            false,
        );

        expect(result.newParents[0].children[0].registrationNumber).toBe("CJWS-7375-STD");
        expect(result.review).toEqual([]);
    });
});

describe("bulkChildrenUpload — review rows", () => {
    it("rejects unknown Reg Nos, bad phones and duplicate Reg Nos with the row number and reason", async () => {
        db.student.findMany.mockResolvedValue([student(1, "CJWS-0001-STD")]);

        const result = await service.bulkChildrenUpload(
            SCHOOL,
            [
                { row: 2, parentName: "Mrs A", phone: "08033770775", regNo: "CJWS-0001-STD" },
                { row: 3, parentName: "Mrs B", phone: "0803", regNo: "CJWS-0001-STD" },
                { row: 4, parentName: "Mrs C", phone: "08099999999", regNo: "CJWS-9999-STD" },
                { row: 5, parentName: "Mrs D", phone: "08088888888", regNo: "CJWS-0001-STD" },
            ],
            {},
            false,
        );

        const reasons = Object.fromEntries(result.review.map((r) => [r.row, r.reason]));
        expect(reasons[3]).toContain("13 digits");
        expect(reasons[4]).toContain("No student in your school matches");
        expect(reasons[5]).toContain("Same Reg No as row 2");
        expect(result.totals.review).toBe(3);
        expect(result.newParents).toHaveLength(1); // row 2 still goes through
    });

    it("catches a stray row with someone else's phone even when that phone's real family is also in the file", async () => {
        // The gap the spec suspected: Mrs Bibiana's own rows and Mr Sunday's
        // stray row share one phone. Her children must link; his must not.
        db.student.findMany.mockResolvedValue([
            student(1, "CJWS-0001-STD"),
            student(2, "CJWS-9255-STD"),
        ]);
        existingParent(9, "Mrs Michael Chinony Bibiana", "2348104338383");

        const result = await service.bulkChildrenUpload(
            SCHOOL,
            [
                { row: 2, parentName: "Mrs Michael Chinony Bibiana", phone: "08104338383", regNo: "CJWS-0001-STD" },
                { row: 27, parentName: "Mr Sunday", phone: "08104338383", regNo: "CJWS-9255-STD" },
            ],
            {},
            true,
        );

        // Her child linked; his row flagged with everything the override button needs.
        expect(db.__tx.student.updateMany).toHaveBeenCalledWith({
            where: { id: { in: [1] } },
            data: { parentId: 9 },
        });
        expect(result.review).toHaveLength(1);
        expect(result.review[0]).toMatchObject({
            row: 27,
            code: "NAME_MISMATCH",
            studentId: 2,
            existingParentId: 9,
            existingParentName: "Mrs Michael Chinony Bibiana",
            existingParentPhone: "2348104338383",
        });
    });

    it("attaches the parent created in the same commit to a within-file mismatch, so the override works at once", async () => {
        db.student.findMany.mockResolvedValue([
            student(1, "CJWS-0001-STD"),
            student(2, "CJWS-0002-STD"),
        ]);
        db.__tx.parent.create.mockResolvedValue({ id: 70 });

        const result = await service.bulkChildrenUpload(
            SCHOOL,
            [
                { row: 2, parentName: "Mrs New", phone: "08033770775", regNo: "CJWS-0001-STD" },
                { row: 3, parentName: "Mr Different", phone: "08033770775", regNo: "CJWS-0002-STD" },
            ],
            {},
            true,
        );

        expect(result.review[0]).toMatchObject({ row: 3, code: "NAME_MISMATCH", existingParentId: 70 });
        // Only the matching row's child was linked.
        expect(db.__tx.student.updateMany).toHaveBeenCalledWith({
            where: { id: { in: [1] } },
            data: { parentId: 70 },
        });
    });

    it("flags a child already linked to a different parent instead of re-linking (one parent per student by default)", async () => {
        db.student.findMany.mockResolvedValue([student(1, "CJWS-0001-STD", { parentId: 44 })]);

        const result = await service.bulkChildrenUpload(
            SCHOOL,
            [{ row: 2, parentName: "Mrs New", phone: "08033770775", regNo: "CJWS-0001-STD" }],
            {},
            true,
        );

        expect(result.review[0].reason).toContain("different parent's account");
        expect(db.$transaction).not.toHaveBeenCalled();
    });
});

describe("linkChildOverride — the explicit admin override", () => {
    const parentRow = { id: 9, name: "Mrs Michael Chinony Bibiana", phone: "2348104338383" };

    it("links the child to the existing account, keeps the uploaded name, and never touches the parent record", async () => {
        db.parent.findFirst.mockResolvedValue(parentRow);
        db.student.findFirst.mockResolvedValue({
            id: 2, name: "Child2", surname: "Test", parentId: null, guardianName: null,
        });

        const result = await service.linkChildOverride(
            SCHOOL, 9,
            { registrationNumber: "cjws-9255- std", uploadedName: "Mr Sunday", row: 27 },
            {}, 42,
        );

        expect(db.student.update).toHaveBeenCalledWith({
            where: { id: 2 },
            data: { parentId: 9, guardianName: "Mr Sunday" },
        });
        expect(result).toMatchObject({ linked: true, alreadyLinked: false });
        expect(result.student.registrationNumber).toBe("CJWS-9255-STD");
        expect(result.parent.name).toBe("Mrs Michael Chinony Bibiana");
    });

    it("never overwrites a guardian name that is already stored", async () => {
        db.parent.findFirst.mockResolvedValue(parentRow);
        db.student.findFirst.mockResolvedValue({
            id: 2, name: "Child2", surname: "Test", parentId: null, guardianName: "Mrs Original",
        });

        await service.linkChildOverride(SCHOOL, 9, { registrationNumber: "CJWS-9255-STD", uploadedName: "Mr Sunday" }, {}, 42);

        expect(db.student.update).toHaveBeenCalledWith({ where: { id: 2 }, data: { parentId: 9 } });
    });

    it("is idempotent when the child is already linked to this parent", async () => {
        db.parent.findFirst.mockResolvedValue(parentRow);
        db.student.findFirst.mockResolvedValue({
            id: 2, name: "Child2", surname: "Test", parentId: 9, guardianName: null,
        });

        const result = await service.linkChildOverride(SCHOOL, 9, { registrationNumber: "CJWS-9255-STD" }, {}, 42);

        expect(db.student.update).not.toHaveBeenCalled();
        expect(result).toMatchObject({ linked: false, alreadyLinked: true });
    });

    it("still refuses a child that belongs to a DIFFERENT parent — the override is only for name mismatches", async () => {
        db.parent.findFirst.mockResolvedValue(parentRow);
        db.student.findFirst.mockResolvedValue({
            id: 2, name: "Child2", surname: "Test", parentId: 44, guardianName: null,
        });

        await expect(
            service.linkChildOverride(SCHOOL, 9, { registrationNumber: "CJWS-9255-STD" }, {}, 42),
        ).rejects.toThrow("different parent");
        expect(db.student.update).not.toHaveBeenCalled();
    });
});

describe("bulkResetPasswords", () => {
    const schoolParents = [
        { id: 1, name: "Mrs Amaje Ann", phone: "2347030581103", email: null },
        { id: 2, name: "Mr Onyechesi", phone: "2348104338383", email: null },
        { id: 3, name: "Mrs Bibiana", phone: "2348012345678", email: null },
    ];

    it("resets every selected parent with a fresh readable password, hashed + stored in generatedPassword", async () => {
        db.parent.findMany.mockResolvedValue(schoolParents.slice(0, 2));

        const result = await service.bulkResetPasswords(SCHOOL, { parentIds: [1, 2] }, {});

        expect(db.parent.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: { in: [1, 2] } }) }),
        );
        expect(result.updated).toBe(2);
        expect(db.__tx.parent.update).toHaveBeenCalledTimes(2);
        for (const p of result.parents) {
            expect(p.password).toMatch(/^Qalox-[a-zA-Z2-9]{8}$/);
            expect(p.password.slice(6)).not.toMatch(/[01OIlio]/);
        }
        expect(db.__tx.parent.update).toHaveBeenCalledWith({
            where: { id: 1 },
            data: {
                password: "hashed-pw",
                generatedPassword: result.parents.find((p: { id: number }) => p.id === 1)!.password,
                // A fresh password means nothing has been sent out yet.
                smsSentAt: null,
                whatsappSentAt: null,
                credsCopiedAt: null,
            },
        });
    });

    it("all=true resets every parent in the school without an id filter", async () => {
        db.parent.findMany.mockResolvedValue(schoolParents);

        const result = await service.bulkResetPasswords(SCHOOL, { all: true }, {});

        const where = db.parent.findMany.mock.calls[0][0].where;
        expect(where.id).toBeUndefined();
        expect(where.children).toBeDefined();
        expect(result.updated).toBe(3);
        expect(db.__tx.parent.update).toHaveBeenCalledTimes(3);
    });

    it("refuses an empty selection", async () => {
        await expect(service.bulkResetPasswords(SCHOOL, { parentIds: [] }, {})).rejects.toThrow("at least one parent");
        expect(db.$transaction).not.toHaveBeenCalled();
    });

    it("404s when none of the ids belong to this school", async () => {
        db.parent.findMany.mockResolvedValue([]);

        await expect(service.bulkResetPasswords(SCHOOL, { parentIds: [999] }, {})).rejects.toThrow("No matching parents");
        expect(db.$transaction).not.toHaveBeenCalled();
    });
});
