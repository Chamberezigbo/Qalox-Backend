// A signed-in school admin or sub-admin changing their own password. The current
// password is checked first, so a session left open on a shared computer cannot
// be used to take the account over.
const mockPrisma: any = {
  admin: { findUnique: jest.fn(), update: jest.fn() },
};
jest.mock("../util/prisma", () => ({ __esModule: true, default: mockPrisma, ...mockPrisma }));
jest.mock("../util/logLoginEvent", () => ({ logLoginEvent: jest.fn() }));

import bcrypt from "bcryptjs";
/* eslint-disable @typescript-eslint/no-var-requires */
const { changePassword } = require("../controller/admin/admin");
const { changePasswordSchema } = require("../schemas/adminSchemas");

const OLD = "OldPassw0rd";
let oldHash: string;

beforeAll(async () => {
  // A cheap hash, only so the real comparison can run.
  oldHash = await bcrypt.hash(OLD, 4);
});

beforeEach(() => {
  jest.resetAllMocks();
  mockPrisma.admin.findUnique.mockResolvedValue({ id: 5, password: oldHash });
  mockPrisma.admin.update.mockResolvedValue({});
});

const run = async (body: object, over: object = {}) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await changePassword({ user: { id: 5, role: "sub_admin" }, body, ...over }, res, next);
  return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0], next };
};

describe("changePassword", () => {
  it("saves the new password as a hash that only the new password opens", async () => {
    const { status, body } = await run({ currentPassword: OLD, newPassword: "BrandNew#2026" });

    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true });
    const saved = mockPrisma.admin.update.mock.calls[0][0];
    expect(saved.where).toEqual({ id: 5 });
    expect(saved.data.password).not.toBe("BrandNew#2026");
    expect(await bcrypt.compare("BrandNew#2026", saved.data.password)).toBe(true);
    expect(await bcrypt.compare(OLD, saved.data.password)).toBe(false);
  });

  it("drops a reset link that was still waiting", async () => {
    await run({ currentPassword: OLD, newPassword: "BrandNew#2026" });
    expect(mockPrisma.admin.update.mock.calls[0][0].data).toMatchObject({
      resetPasswordToken: null,
      resetPasswordExpires: null,
    });
  });

  it("only ever changes the signed-in admin's own password", async () => {
    // Even if the body carries someone else's id, the token's admin is the one used.
    await run({ currentPassword: OLD, newPassword: "BrandNew#2026", id: 99, adminId: 99 });
    expect(mockPrisma.admin.findUnique.mock.calls[0][0].where).toEqual({ id: 5 });
    expect(mockPrisma.admin.update.mock.calls[0][0].where).toEqual({ id: 5 });
  });

  it("refuses a wrong current password without changing anything", async () => {
    const { status, body } = await run({ currentPassword: "not-it", newPassword: "BrandNew#2026" });

    // 400, not 401, so a typo is never mistaken for an expired sign-in.
    expect(status).toBe(400);
    expect(body.code).toBe("INVALID_CURRENT_PASSWORD");
    expect(mockPrisma.admin.update).not.toHaveBeenCalled();
  });

  it("refuses a new password that is the same as the current one", async () => {
    const { status, body } = await run({ currentPassword: OLD, newPassword: OLD });

    expect(status).toBe(400);
    expect(body.code).toBe("SAME_PASSWORD");
    expect(mockPrisma.admin.update).not.toHaveBeenCalled();
  });

  it("says so when the admin no longer exists", async () => {
    mockPrisma.admin.findUnique.mockResolvedValue(null);
    const { status, body } = await run({ currentPassword: OLD, newPassword: "BrandNew#2026" });

    expect(status).toBe(404);
    expect(body.code).toBe("NOT_FOUND");
    expect(mockPrisma.admin.update).not.toHaveBeenCalled();
  });

  it("hands an unexpected failure to the error handler", async () => {
    mockPrisma.admin.update.mockRejectedValue(new Error("db down"));
    const { next } = await run({ currentPassword: OLD, newPassword: "BrandNew#2026" });
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: "db down" }));
  });
});

describe("changePasswordSchema", () => {
  const check = (body: object) => changePasswordSchema.validate(body, { abortEarly: false });

  it("accepts a current password and a new one of 8 to 72 characters", () => {
    expect(check({ currentPassword: "x", newPassword: "12345678" }).error).toBeUndefined();
    expect(check({ currentPassword: "x", newPassword: "a".repeat(72) }).error).toBeUndefined();
  });

  it.each([
    ["a new password under 8 characters", { currentPassword: "x", newPassword: "1234567" }],
    ["a new password over 72 characters (bcrypt would ignore the rest)", { currentPassword: "x", newPassword: "a".repeat(73) }],
    ["no current password", { newPassword: "12345678" }],
    ["an empty current password", { currentPassword: "", newPassword: "12345678" }],
    ["no new password", { currentPassword: "x" }],
  ])("refuses %s", (_name, body) => {
    expect(check(body).error).toBeDefined();
  });
});

export {};
