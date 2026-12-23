// The super admin's SMS goes out in the same format as the school portal's
// absence SMS: one request per phone, the sender ID taken from the school's
// own name, "School name: " in front of the text, and no route asked for.
// Nothing here talks to a database or to the SMS provider.
jest.mock("../util/prisma", () => ({
  school: { findMany: jest.fn() },
  admin: { findUnique: jest.fn() },
  platformCommunication: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
}));
jest.mock("../Services/BulkSmsService", () => ({ sendSms: jest.fn() }));
jest.mock("../Services/EmailService", () => ({ sendBulkEmail: jest.fn() }));
jest.mock("../config/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const prisma = require("../util/prisma");
const { sendSms } = require("../Services/BulkSmsService");
const controller = require("../controller/superadmin/CommunicationsController");

const school = (over = {}) => ({
  id: 1, name: "Greenfield Academy", prefix: "GFA", email: "info@greenfield.test", isSuspended: false,
  phoneNumber: "08011111111", admins: [{ phone: "08099999999" }], ...over,
});

/** What the provider answers for one accepted SMS. */
const accepted = (raw = {}) => ({ success: true, status: "success", totalSent: 1, cost: 5.5, messageId: "m1", message: undefined, raw });
const refused = (message) => ({ success: false, status: "error", totalSent: 0, cost: 0, messageId: null, message, raw: {} });

const fakeRes = () => {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
};

/** Sends an SMS from the super admin's compose screen and returns what the server answered. */
const send = async (body = {}) => {
  const res = fakeRes();
  const next = jest.fn();
  await controller.sendCommunication(
    { admin: { id: 7 }, body: { type: "sms", message: "Your term report is ready.", recipientTarget: "all", ...body } },
    res,
    next
  );
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0];
};

beforeEach(() => {
  jest.clearAllMocks();
  prisma.platformCommunication.create.mockImplementation(async ({ data }) => ({ id: 1, ...data }));
  prisma.platformCommunication.update.mockImplementation(async ({ data }) => ({ id: 1, type: "sms", message: "Your term report is ready.", recipientTarget: "all", ...data }));
  sendSms.mockResolvedValue(accepted());
});

describe("an SMS to schools uses the absence-SMS format", () => {
  it("sends one request per school, from the school's own name, with the name in front", async () => {
    prisma.school.findMany.mockResolvedValue([
      school(),
      school({ id: 2, name: "Royal Kids School", phoneNumber: "+234 802 222 2222" }),
    ]);

    const answer = await send();

    expect(sendSms).toHaveBeenCalledTimes(2);
    expect(sendSms).toHaveBeenNthCalledWith(1, {
      recipients: ["2348011111111"],
      message: "Greenfield Academy: Your term report is ready.",
      sender: "Greenfield",
    });
    expect(sendSms).toHaveBeenNthCalledWith(2, {
      recipients: ["2348022222222"],
      message: "Royal Kids School: Your term report is ready.",
      sender: "Royal",
    });
    expect(answer.success).toBe(true);
    expect(answer.message).toBe("SMS sent to 2 of 2 recipients.");
    expect(prisma.platformCommunication.create.mock.calls[0][0].data).toMatchObject({ status: "sent", recipientCount: 2 });
  });

  it("asks for no route, exactly as the absence SMS does", async () => {
    prisma.school.findMany.mockResolvedValue([school()]);
    await send();
    expect(sendSms.mock.calls[0][0]).not.toHaveProperty("gateway");
  });

  it("keeps the sender ID within the provider's 11 characters, letters and digits only", async () => {
    prisma.school.findMany.mockResolvedValue([school({ name: "Internationale-Montessori School" })]);
    await send();
    expect(sendSms.mock.calls[0][0].sender).toBe("Internation");
  });

  it("tidies the name it writes in front: no stray spaces, a plain apostrophe", async () => {
    prisma.school.findMany.mockResolvedValue([school({ name: "Minder’s  Touch School " })]);
    await send();
    expect(sendSms.mock.calls[0][0]).toMatchObject({
      message: "Minder's Touch School: Your term report is ready.",
      sender: "Minders",
    });
  });

  it("falls back to the school's prefix as the sender when its name has no letters or digits", async () => {
    prisma.school.findMany.mockResolvedValue([school({ name: "***", prefix: "GFA" })]);
    await send();
    expect(sendSms.mock.calls[0][0].sender).toBe("GFA");
  });

  it("uses the head admin's phone when the school has none of its own", async () => {
    prisma.school.findMany.mockResolvedValue([school({ phoneNumber: null })]);
    await send();
    expect(sendSms.mock.calls[0][0].recipients).toEqual(["2348099999999"]);
  });

  it("texts a phone shared by sister schools once, in the first school's name", async () => {
    prisma.school.findMany.mockResolvedValue([
      school({ id: 1, name: "Alpha College" }),
      school({ id: 2, name: "Alpha Nursery" }),
    ]);

    const answer = await send();

    expect(sendSms).toHaveBeenCalledTimes(1);
    expect(sendSms.mock.calls[0][0].message).toBe("Alpha College: Your term report is ready.");
    expect(answer.message).toBe("SMS sent to 1 of 1 recipient.");
  });

  it("leaves the text itself exactly as it was typed", async () => {
    prisma.school.findMany.mockResolvedValue([school()]);
    await send({ message: "Line one\nLine two: 50% off" });
    expect(sendSms.mock.calls[0][0].message).toBe("Greenfield Academy: Line one\nLine two: 50% off");
  });
});

describe("what the super admin is told", () => {
  const two = () =>
    prisma.school.findMany.mockResolvedValue([school(), school({ id: 2, name: "Royal Kids School", phoneNumber: "08022222222" })]);

  it("says partial, with the reason, when one school's SMS is refused and still sends the rest", async () => {
    two();
    sendSms.mockResolvedValueOnce(refused("Insufficient balance")).mockResolvedValueOnce(accepted());

    const answer = await send();

    expect(sendSms).toHaveBeenCalledTimes(2);
    expect(answer.success).toBe(true);
    expect(answer.message).toBe("SMS sent to 1 of 2 recipients. Not sent to the rest: Insufficient balance");
    expect(prisma.platformCommunication.create.mock.calls[0][0].data).toMatchObject({ status: "partial", recipientCount: 2 });
    expect(prisma.platformCommunication.create.mock.calls[0][0].data.sentAt).toBeInstanceOf(Date);
  });

  it("says failed, with the provider's reason, when nobody was reached", async () => {
    two();
    sendSms.mockResolvedValue(refused("BSNG-2013: route not allowed"));

    const answer = await send();

    expect(answer.message).toBe("SMS dispatch failed: BSNG-2013: route not allowed");
    expect(prisma.platformCommunication.create.mock.calls[0][0].data).toMatchObject({ status: "failed", sentAt: null });
  });

  it("says failed with the reason when the SMS service cannot be used at all", async () => {
    two();
    sendSms.mockRejectedValue(new Error("BULKSMSNIGERIA_API_TOKEN must be set in the environment"));

    const answer = await send();

    expect(answer.message).toBe("SMS dispatch failed: BULKSMSNIGERIA_API_TOKEN must be set in the environment");
    expect(prisma.platformCommunication.create.mock.calls[0][0].data.status).toBe("failed");
  });

  it("carries on to the next school when one request throws", async () => {
    two();
    sendSms.mockRejectedValueOnce(new Error("socket hang up")).mockResolvedValueOnce(accepted());

    const answer = await send();

    expect(sendSms).toHaveBeenCalledTimes(2);
    expect(answer.message).toBe("SMS sent to 1 of 2 recipients. Not sent to the rest: socket hang up");
  });

  it("says there is nobody to reach when no school has a phone", async () => {
    prisma.school.findMany.mockResolvedValue([school({ phoneNumber: null, admins: [] })]);

    const answer = await send();

    expect(sendSms).not.toHaveBeenCalled();
    expect(answer.message).toMatch(/^SMS dispatch failed: No reachable recipients/);
  });

  it("passes on a note from the provider about the route it used", async () => {
    prisma.school.findMany.mockResolvedValue([school()]);
    sendSms.mockResolvedValue(accepted({ data: { route_notice: "Sent on direct-refund." } }));

    const answer = await send();

    expect(answer.message).toBe("SMS sent to 1 of 1 recipient. Provider note: Sent on direct-refund.");
  });
});

describe("a recipient with no school", () => {
  it("texts a marketer in the platform's own name, on the corporate route, with nothing in front", async () => {
    prisma.admin.findUnique.mockResolvedValue({ email: "m@qalox.test", phone: "08033333333", role: "marketer" });

    const answer = await send({ recipientTarget: "marketer:4" });

    expect(sendSms).toHaveBeenCalledTimes(1);
    expect(sendSms).toHaveBeenCalledWith({
      recipients: ["2348033333333"],
      message: "Your term report is ready.",
      sender: "Qalox",
      gateway: "direct-corporate",
    });
    expect(answer.message).toBe("SMS sent to 1 of 1 recipient.");
  });
});

describe("a retry", () => {
  it("goes out in the same format as the first send", async () => {
    prisma.platformCommunication.findUnique.mockResolvedValue({
      id: 1, type: "sms", subject: null, message: "Your term report is ready.", recipientTarget: "all",
      targetSchoolIds: null, status: "failed", sentAt: null,
    });
    prisma.school.findMany.mockResolvedValue([school()]);
    const res = fakeRes();

    await controller.retryCommunication({ params: { id: "1" } }, res, jest.fn());

    expect(sendSms).toHaveBeenCalledWith({
      recipients: ["2348011111111"],
      message: "Greenfield Academy: Your term report is ready.",
      sender: "Greenfield",
    });
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, message: "SMS sent to 1 of 1 recipient." });
  });
});

describe("an email is left as it was", () => {
  it("does not touch the SMS service", async () => {
    const emailService = require("../Services/EmailService");
    emailService.sendBulkEmail.mockResolvedValue({ sent: 1, failed: 0 });
    prisma.school.findMany.mockResolvedValue([school()]);

    const answer = await send({ type: "email", subject: "Hello" });

    expect(sendSms).not.toHaveBeenCalled();
    expect(emailService.sendBulkEmail).toHaveBeenCalledWith(expect.objectContaining({ recipients: ["info@greenfield.test"] }));
    expect(answer.message).toBe("Email sent to 1 of 1 recipients.");
  });
});
