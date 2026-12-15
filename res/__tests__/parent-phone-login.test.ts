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
jest.mock("../util/jwt", () => ({ signParentToken: jest.fn(() => "parent-token") }));
jest.mock("../util/logLoginEvent", () => ({ logLoginEvent: jest.fn() }));

import bcrypt from "bcryptjs";
import prisma from "../util/prisma";
import { ParentAuthService } from "../Services/auth/ParentAuthService";
import { AdminParentService } from "../Services/admin/AdminParentService";
import { logLoginEvent } from "../util/logLoginEvent";

const db = prisma as unknown as {
    parent: {
        findMany: jest.Mock;
        findUnique: jest.Mock;
        create: jest.Mock;
        update: jest.Mock;
    };
    student: {
        findMany: jest.Mock;
        update: jest.Mock;
    };
};
const compare = bcrypt.compare as jest.Mock;
const hash = bcrypt.hash as jest.Mock;
const loginEvent = logLoginEvent as jest.Mock;

describe("parent phone login", () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it("normalizes a local number and logs in using a matching international-format number", async () => {
        const account = {
            id: 8,
            email: null,
            phone: "+234 801 234 5678",
            name: "Ada Obi",
            password: "hashed-password",
        };
        db.parent.findMany.mockResolvedValue([{ id: account.id, phone: account.phone }]);
        db.parent.findUnique
            .mockResolvedValueOnce({ id: account.id, email: null, phone: account.phone, name: account.name })
            .mockResolvedValueOnce(account);
        compare.mockResolvedValue(true);

        const result = await new ParentAuthService().login({ phone: "0801 234 5678", password: "secret" });

        expect(db.parent.findMany).toHaveBeenCalledWith({
            where: { phone: { contains: "5678" } },
            select: { id: true, phone: true },
        });
        expect(result).toEqual({
            token: "parent-token",
            parent: { id: 8, email: null, phone: "+234 801 234 5678", name: "Ada Obi" },
        });
        expect(loginEvent).toHaveBeenCalledTimes(1);
    });

    it("rejects ambiguous phone numbers instead of choosing an account", async () => {
        db.parent.findMany.mockResolvedValue([
            { id: 8, phone: "08012345678" },
            { id: 9, phone: "+2348012345678" },
        ]);

        await expect(new ParentAuthService().login({ phone: "08012345678", password: "secret" }))
            .rejects.toMatchObject({ statusCode: 409 });
        expect(db.parent.findUnique).not.toHaveBeenCalled();
        expect(compare).not.toHaveBeenCalled();
    });

    it("rejects an incorrect password", async () => {
        const account = { id: 8, email: null, phone: "08012345678", name: "Ada Obi", password: "hashed-password" };
        db.parent.findMany.mockResolvedValue([{ id: account.id, phone: account.phone }]);
        db.parent.findUnique
            .mockResolvedValueOnce({ id: account.id, email: null, phone: account.phone, name: account.name })
            .mockResolvedValueOnce(account);
        compare.mockResolvedValue(false);

        await expect(new ParentAuthService().login({ phone: account.phone, password: "wrong" }))
            .rejects.toMatchObject({ statusCode: 401 });
        expect(loginEvent).not.toHaveBeenCalled();
    });

    it("allows an admin to create a parent account with a phone and no email", async () => {
        const createdAt = new Date("2026-12-15T00:00:00Z");
        db.parent.findMany.mockResolvedValue([]);
        db.student.findMany.mockResolvedValue([
            { id: 21, name: "Ada", surname: "Obi", registrationNumber: "ST-21", parentId: null },
        ]);
        hash.mockResolvedValue("hashed-password");
        db.parent.create.mockImplementation(({ data }) =>
            Promise.resolve({ id: 15, ...data, createdAt }),
        );
        db.student.update.mockResolvedValue({});

        const result = await new AdminParentService().createOrLinkParent({
            schoolId: 3,
            name: "Ada's parent",
            phone: "0801 234 5678",
            registrationNumbers: ["ST-21"],
        });

        expect(db.parent.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                name: "Ada's parent",
                email: null,
                phone: "2348012345678",
                password: "hashed-password",
            }),
        });
        expect(result).toMatchObject({ email: null, phone: "2348012345678", linkedStudents: [{ id: 21 }] });
    });
});
