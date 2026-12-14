export {}; // module scope, so top-level names don't collide with coupon-edit.test.ts

// A school redeeming a coupon: a second redemption is allowed once the
// earlier free period has elapsed (that was the point of maxRedemptions > 1),
// refused while free access is still running, and the global redemption
// limit and the paid-plan guard still hold.
const mockPrisma: any = {
  coupon: { findUnique: jest.fn() },
  schoolSubscription: { findFirst: jest.fn() },
  $transaction: jest.fn(),
};
jest.mock("../util/prisma", () => mockPrisma);

const mockGrantTrial = jest.fn();
jest.mock("../Services/BillingService", () => ({ grantTrial: mockGrantTrial }));

/* eslint-disable @typescript-eslint/no-var-requires */
const { redeemCoupon } = require("../controller/admin/AdminBillingController");

const DAY = 24 * 60 * 60 * 1000;

const tx: any = {
  coupon: { update: jest.fn() },
  couponRedemption: { create: jest.fn() },
};

const call = async (body: object = { code: "LAUNCH30" }) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await redeemCoupon({ schoolId: 7, body }, res, next);
  return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0], next };
};

const coupon = {
  id: 4,
  code: "LAUNCH30",
  billingPlanId: 2,
  freeDays: 30,
  maxRedemptions: 2,
  redemptionCount: 1,
  expiresAt: null,
  isActive: true,
};

beforeEach(() => {
  jest.resetAllMocks();
  mockPrisma.coupon.findUnique.mockResolvedValue({ ...coupon });
  mockPrisma.schoolSubscription.findFirst.mockResolvedValue(null);
  mockPrisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
  mockGrantTrial.mockResolvedValue({ trialEndsAt: new Date(Date.now() + 30 * DAY) });
});

describe("redeeming again after the free days have elapsed", () => {
  it("lets a school use the coupon's remaining redemption once its trial has ended", async () => {
    mockPrisma.schoolSubscription.findFirst.mockResolvedValue({
      status: "trial",
      trialEndsAt: new Date(Date.now() - 1 * DAY),
    });

    const { status, body } = await call();

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockGrantTrial).toHaveBeenCalledWith(
      expect.objectContaining({ schoolId: 7, billingPlanId: 2, durationDays: 30 })
    );
    expect(tx.coupon.update).toHaveBeenCalledWith({
      where: { id: 4 },
      data: { redemptionCount: { increment: 1 } },
    });
    expect(tx.couponRedemption.create).toHaveBeenCalledWith({ data: { couponId: 4, schoolId: 7 } });
  });

  it("also redeems for a school with no subscription history at all", async () => {
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });

  it("refuses while the school's free access is still running, and writes nothing", async () => {
    mockPrisma.schoolSubscription.findFirst.mockResolvedValue({
      status: "trial",
      trialEndsAt: new Date(Date.now() + 10 * DAY),
    });

    const { status, body } = await call();

    expect(status).toBe(400);
    expect(body.code).toBe("FREE_ACCESS_ACTIVE");
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("the guards that stay", () => {
  it("refuses once the coupon's redemption limit is spent", async () => {
    mockPrisma.coupon.findUnique.mockResolvedValue({ ...coupon, redemptionCount: 2 });
    const { status, body } = await call();
    expect(status).toBe(400);
    expect(body.code).toBe("COUPON_EXHAUSTED");
  });

  it("refuses a school on a paid plan", async () => {
    mockPrisma.schoolSubscription.findFirst.mockResolvedValue({ status: "active", trialEndsAt: null });
    const { status, body } = await call();
    expect(status).toBe(400);
    expect(body.code).toBe("ALREADY_PAID");
  });

  it("refuses an expired coupon", async () => {
    mockPrisma.coupon.findUnique.mockResolvedValue({ ...coupon, expiresAt: new Date(Date.now() - DAY) });
    const { status, body } = await call();
    expect(status).toBe(400);
    expect(body.code).toBe("COUPON_EXPIRED");
  });

  it("refuses an unknown or deactivated code", async () => {
    mockPrisma.coupon.findUnique.mockResolvedValue(null);
    const { status, body } = await call();
    expect(status).toBe(404);
    expect(body.code).toBe("COUPON_NOT_FOUND");
  });
});
