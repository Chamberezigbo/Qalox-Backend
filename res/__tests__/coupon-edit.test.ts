// Super Admin editing a coupon: only what was sent changes, bad values are refused
// before anything is written, and the redeem counter can never be set by hand.
const mockPrisma: any = {
  coupon: { findUnique: jest.fn(), update: jest.fn() },
  billingPlan: { findUnique: jest.fn() },
};
jest.mock("../util/prisma", () => mockPrisma);

/* eslint-disable @typescript-eslint/no-var-requires */
const { updateCoupon } = require("../controller/superadmin/CouponController");

const call = async (body: object, params: object = { id: "4" }) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await updateCoupon({ admin: { id: 1 }, params, body }, res, next);
  return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0], next };
};

const saved = { id: 4, code: "LAUNCH30", freeDays: 45, billingPlan: { id: 2, name: "Premium" } };

beforeEach(() => {
  jest.resetAllMocks();
  mockPrisma.coupon.findUnique.mockResolvedValue({ redemptionCount: 0 });
  mockPrisma.billingPlan.findUnique.mockResolvedValue({ id: 2 });
  mockPrisma.coupon.update.mockResolvedValue(saved);
});

const writtenData = () => mockPrisma.coupon.update.mock.calls[0][0].data;

describe("editing a coupon", () => {
  it("changes only the fields that were sent, and returns the coupon with its plan name", async () => {
    const { status, body } = await call({ freeDays: 45 });
    expect(status).toBe(200);
    expect(body).toEqual({ success: true, message: "Coupon updated", data: saved });
    expect(mockPrisma.coupon.update).toHaveBeenCalledWith({
      where: { id: 4 },
      data: { freeDays: 45 },
      include: { billingPlan: { select: { id: true, name: true } } },
    });
  });

  it("trims and upper-cases the code, like creating one does", async () => {
    await call({ code: "  spring-25 " });
    expect(writtenData()).toEqual({ code: "SPRING-25" });
  });

  it("accepts every field at once, turning the numbers and the date into the right types", async () => {
    await call({ code: "NEW1", billingPlanId: "2", freeDays: "60", maxRedemptions: "10", expiresAt: "2027-03-01" });
    expect(writtenData()).toEqual({
      code: "NEW1",
      billingPlanId: 2,
      freeDays: 60,
      maxRedemptions: 10,
      expiresAt: new Date("2027-03-01"),
    });
  });

  it("clears the limit and the expiry when they are sent empty, so the coupon has no limit and never expires", async () => {
    await call({ maxRedemptions: null, expiresAt: "" });
    expect(writtenData()).toEqual({ maxRedemptions: null, expiresAt: null });
  });

  it("never lets the caller set the redeem counter, the active flag or the creator", async () => {
    await call({ freeDays: 30, redemptionCount: 0, isActive: true, createdByAdminId: 99, id: 12 });
    expect(writtenData()).toEqual({ freeDays: 30 });
  });
});

describe("refusing bad edits, and writing nothing", () => {
  it.each([
    ["zero free days", { freeDays: 0 }],
    ["part of a day", { freeDays: 1.5 }],
    ["free days that are not a number", { freeDays: "abc" }],
    ["a limit of zero", { maxRedemptions: 0 }],
    ["a fractional limit", { maxRedemptions: 2.5 }],
    ["a date that is not a date", { expiresAt: "not-a-date" }],
    ["a code with spaces or symbols", { code: "BAD CODE!" }],
    ["an empty code", { code: "   " }],
    ["a code longer than the column", { code: "A".repeat(51) }],
    ["a plan id that is not a number", { billingPlanId: "premium" }],
  ])("%s", async (_name, body) => {
    const { status, body: out } = await call(body);
    expect(status).toBe(400);
    expect(out).toMatchObject({ success: false, code: "INVALID_REQUEST" });
    expect(mockPrisma.coupon.update).not.toHaveBeenCalled();
  });

  it("an empty edit says there is nothing to change", async () => {
    const { status, body } = await call({});
    expect(status).toBe(400);
    expect(body.message).toBe("Nothing to change");
    expect(mockPrisma.coupon.update).not.toHaveBeenCalled();
  });

  it("a coupon id that is not a number", async () => {
    const { status } = await call({ freeDays: 10 }, { id: "abc" });
    expect(status).toBe(400);
    expect(mockPrisma.coupon.findUnique).not.toHaveBeenCalled();
  });
});

describe("what the database has to say", () => {
  it("404s on a coupon that does not exist", async () => {
    mockPrisma.coupon.findUnique.mockResolvedValue(null);
    const { status, body } = await call({ freeDays: 10 });
    expect(status).toBe(404);
    expect(body.code).toBe("COUPON_NOT_FOUND");
    expect(mockPrisma.coupon.update).not.toHaveBeenCalled();
  });

  it("404s on a plan that does not exist", async () => {
    mockPrisma.billingPlan.findUnique.mockResolvedValue(null);
    const { status, body } = await call({ billingPlanId: 99 });
    expect(status).toBe(404);
    expect(body.code).toBe("PLAN_NOT_FOUND");
    expect(mockPrisma.coupon.update).not.toHaveBeenCalled();
  });

  it("does not look up a plan when the plan is not being changed", async () => {
    await call({ freeDays: 10 });
    expect(mockPrisma.billingPlan.findUnique).not.toHaveBeenCalled();
  });

  it("answers 409 when the new code is already taken", async () => {
    mockPrisma.coupon.update.mockRejectedValue({ code: "P2002" });
    const { status, body } = await call({ code: "TAKEN" });
    expect(status).toBe(409);
    expect(body.code).toBe("DUPLICATE_CODE");
  });

  it("answers 404 when the coupon is deleted between the check and the save", async () => {
    mockPrisma.coupon.update.mockRejectedValue({ code: "P2025" });
    const { status } = await call({ freeDays: 10 });
    expect(status).toBe(404);
  });

  it("hands an unexpected failure to the error middleware", async () => {
    mockPrisma.coupon.update.mockRejectedValue(new Error("db down"));
    const { next, status } = await call({ freeDays: 10 });
    expect(status).toBeUndefined();
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });
});

describe("the redemption limit against schools that already redeemed", () => {
  beforeEach(() => mockPrisma.coupon.findUnique.mockResolvedValue({ redemptionCount: 3 }));

  it("refuses a limit lower than the number already redeemed, and says why", async () => {
    const { status, body } = await call({ maxRedemptions: 2 });
    expect(status).toBe(400);
    expect(body.code).toBe("LIMIT_BELOW_REDEEMED");
    expect(body.message).toContain("3 schools have already redeemed");
    expect(mockPrisma.coupon.update).not.toHaveBeenCalled();
  });

  it("allows a limit equal to the number already redeemed (that closes the coupon)", async () => {
    const { status } = await call({ maxRedemptions: 3 });
    expect(status).toBe(200);
    expect(writtenData()).toEqual({ maxRedemptions: 3 });
  });

  it("allows removing the limit altogether", async () => {
    const { status } = await call({ maxRedemptions: null });
    expect(status).toBe(200);
  });

  it("still lets the other fields change on a coupon that has been redeemed", async () => {
    const { status } = await call({ freeDays: 90, expiresAt: "2027-06-30" });
    expect(status).toBe(200);
  });
});
