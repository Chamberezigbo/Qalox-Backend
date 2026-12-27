// A school notice (Admin > Notices) used to be written down for the admin's own history and, if ticked,
// sent as an SMS: nothing in the teacher, student or parent portals showed it and nobody got a pop-up.
// Now it lands in the bell of everybody it is for, and pops up for whoever switched pop-ups on.
const mockPrisma = {
  staff: { findMany: jest.fn(), count: jest.fn() },
  student: { findMany: jest.fn(), count: jest.fn() },
  userNotification: { createMany: jest.fn() },
  parentAlert: { createMany: jest.fn() },
  broadcast: { create: jest.fn() },
};
jest.mock("../util/prisma", () => mockPrisma);
jest.mock("../config/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("../Services/BulkSmsService", () => ({ sendSms: jest.fn() }));

const logger = require("../config/logger");
const PushService = require("../Services/PushService");
const NoticeDelivery = require("../Services/NoticeDeliveryService");
const NoticeController = require("../controller/admin/NoticeController");

const { deliverNotice } = NoticeDelivery;
const NOTICE = { schoolId: 7, title: "School resumes", message: "Resumption is on Monday 5 January at 8am.", broadcastId: 9 };

let notifyUsers;

beforeEach(() => {
  jest.resetAllMocks();
  jest.restoreAllMocks();
  delete process.env.PUSH_SHOW_DETAILS;
  notifyUsers = jest.spyOn(PushService, "notifyUsers").mockResolvedValue(1);
  mockPrisma.userNotification.createMany.mockResolvedValue({ count: 0 });
  mockPrisma.parentAlert.createMany.mockResolvedValue({ count: 0 });
  mockPrisma.staff.findMany.mockResolvedValue([]);
  mockPrisma.student.findMany.mockResolvedValue([]);
});

const staffRows = (...ids) => ids.map((id) => ({ id }));
const studentRows = (...pairs) => pairs.map(([id, parentId]) => ({ id, parentId }));

describe("teachers", () => {
  it("puts the notice in every staff member's bell, then pops it up for them", async () => {
    mockPrisma.staff.findMany.mockResolvedValue(staffRows(3, 4));

    const delivered = await deliverNotice({ ...NOTICE, recipientType: "teachers" });

    expect(mockPrisma.userNotification.createMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.userNotification.createMany).toHaveBeenCalledWith({
      data: [3, 4].map((recipientId) => ({ recipientType: "teacher", recipientId, schoolId: 7, title: NOTICE.title, message: NOTICE.message, type: "notice" })),
    });
    expect(notifyUsers).toHaveBeenCalledTimes(1);
    expect(notifyUsers).toHaveBeenCalledWith("teacher", [3, 4], { title: NOTICE.title, body: NOTICE.message, url: "/staff/dashboard", tag: "notice-9" });
    expect(delivered).toEqual({ teachers: 2, students: 0, parents: 0 });
    // Teachers only: nobody else's list is even looked up.
    expect(mockPrisma.student.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.parentAlert.createMany).not.toHaveBeenCalled();
  });

  it("looks only at this school's staff", async () => {
    await deliverNotice({ ...NOTICE, recipientType: "teachers" });
    expect(mockPrisma.staff.findMany.mock.calls[0][0].where).toEqual({ schoolId: 7 });
  });
});

describe("students", () => {
  it("puts the notice in the bell of every ACTIVE student of the school, then pops it up for them", async () => {
    mockPrisma.student.findMany.mockResolvedValue(studentRows([11, 5], [12, null]));

    const delivered = await deliverNotice({ ...NOTICE, recipientType: "students" });

    expect(mockPrisma.student.findMany.mock.calls[0][0].where).toEqual({ schoolId: 7, status: "active" });
    expect(mockPrisma.userNotification.createMany).toHaveBeenCalledWith({
      data: [11, 12].map((recipientId) => ({ recipientType: "student", recipientId, schoolId: 7, title: NOTICE.title, message: NOTICE.message, type: "notice" })),
    });
    expect(notifyUsers).toHaveBeenCalledWith("student", [11, 12], expect.objectContaining({ title: NOTICE.title, body: NOTICE.message, url: "/student/dashboard" }));
    expect(delivered).toEqual({ teachers: 0, students: 2, parents: 0 });
    expect(mockPrisma.parentAlert.createMany).not.toHaveBeenCalled(); // students only
  });
});

describe("parents", () => {
  it("gives each parent ONE alert however many of their children are in the school, filed under the first child", async () => {
    mockPrisma.student.findMany.mockResolvedValue(studentRows([11, 5], [12, 5], [13, 6], [14, null]));

    const delivered = await deliverNotice({ ...NOTICE, recipientType: "parents" });

    const text = `${NOTICE.title}: ${NOTICE.message}`; // an alert has no title of its own
    expect(mockPrisma.parentAlert.createMany).toHaveBeenCalledWith({
      data: [
        { parentId: 5, studentId: 11, type: "general", message: text },
        { parentId: 6, studentId: 13, type: "general", message: text },
      ],
    });
    expect(notifyUsers).toHaveBeenCalledWith("parent", [5, 6], expect.objectContaining({ title: NOTICE.title, body: NOTICE.message, url: "/parent/dashboard", tag: "notice-9" }));
    expect(delivered).toEqual({ teachers: 0, students: 0, parents: 2 });
    expect(mockPrisma.userNotification.createMany).not.toHaveBeenCalled(); // parents only
  });

  it("does nothing for parents when no student has a parent account", async () => {
    mockPrisma.student.findMany.mockResolvedValue(studentRows([11, null]));
    const delivered = await deliverNotice({ ...NOTICE, recipientType: "parents" });
    expect(mockPrisma.parentAlert.createMany).not.toHaveBeenCalled();
    expect(notifyUsers).not.toHaveBeenCalled();
    expect(delivered.parents).toBe(0);
  });
});

describe("everybody", () => {
  it("reaches teachers, students and parents, looking the students up once", async () => {
    mockPrisma.staff.findMany.mockResolvedValue(staffRows(3));
    mockPrisma.student.findMany.mockResolvedValue(studentRows([11, 5], [12, 6]));

    const delivered = await deliverNotice({ ...NOTICE, recipientType: "all" });

    expect(delivered).toEqual({ teachers: 1, students: 2, parents: 2 });
    expect(mockPrisma.student.findMany).toHaveBeenCalledTimes(1);
    expect(notifyUsers.mock.calls.map((call) => call[0]).sort()).toEqual(["parent", "student", "teacher"]);
  });

  it("sends pop-ups only after that audience's rows are saved", async () => {
    mockPrisma.staff.findMany.mockResolvedValue(staffRows(3));
    const order = [];
    mockPrisma.userNotification.createMany.mockImplementation(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      order.push("saved");
      return { count: 1 };
    });
    notifyUsers.mockImplementation(() => {
      order.push("popup");
      return Promise.resolve(1);
    });

    await deliverNotice({ ...NOTICE, recipientType: "teachers" });

    expect(order).toEqual(["saved", "popup"]);
  });
});

describe("a campus-restricted sub-admin", () => {
  it("reaches only the people of their own campuses", async () => {
    const req = { campusIds: [4] };

    await deliverNotice({ ...NOTICE, recipientType: "all", req });

    expect(mockPrisma.staff.findMany.mock.calls[0][0].where).toEqual({ AND: [{ schoolId: 7 }, { campusId: { in: [4] } }] });
    const studentWhere = mockPrisma.student.findMany.mock.calls[0][0].where;
    expect(studentWhere.AND[0]).toEqual({ schoolId: 7, status: "active" });
    expect(JSON.stringify(studentWhere.AND[1])).toContain('"in":[4]');
  });
});

describe("a big school and a bad day", () => {
  it("saves a large audience in chunks of 1000 rows", async () => {
    mockPrisma.staff.findMany.mockResolvedValue(staffRows(...Array.from({ length: 2500 }, (_v, i) => i + 1)));

    const delivered = await deliverNotice({ ...NOTICE, recipientType: "teachers" });

    expect(mockPrisma.userNotification.createMany.mock.calls.map((call) => call[0].data.length)).toEqual([1000, 1000, 500]);
    expect(delivered.teachers).toBe(2500);
    expect(notifyUsers.mock.calls[0][1]).toHaveLength(2500);
  });

  it("does nobody a pop-up when there is nobody to tell", async () => {
    await deliverNotice({ ...NOTICE, recipientType: "all" });
    expect(mockPrisma.userNotification.createMany).not.toHaveBeenCalled();
    expect(notifyUsers).not.toHaveBeenCalled();
  });

  it("gives no pop-up for an audience that could not be saved, still serves the others, and never throws", async () => {
    mockPrisma.staff.findMany.mockResolvedValue(staffRows(3));
    mockPrisma.student.findMany.mockResolvedValue(studentRows([11, 5]));
    mockPrisma.userNotification.createMany.mockImplementation(async ({ data }) => {
      if (data[0].recipientType === "teacher") throw new Error("db down");
      return { count: data.length };
    });

    const delivered = await deliverNotice({ ...NOTICE, recipientType: "all" });

    expect(delivered).toEqual({ teachers: 0, students: 1, parents: 1 });
    expect(notifyUsers.mock.calls.map((call) => call[0]).sort()).toEqual(["parent", "student"]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("[NOTICE_DELIVERY]"), expect.objectContaining({ audience: "teachers", broadcastId: 9 }));
  });

  it("does not throw when a lookup fails", async () => {
    mockPrisma.staff.findMany.mockRejectedValue(new Error("db down"));
    await expect(deliverNotice({ ...NOTICE, recipientType: "teachers" })).resolves.toEqual({ teachers: 0, students: 0, parents: 0 });
    expect(logger.error).toHaveBeenCalled();
  });

  it.each([
    ["throws", () => notifyUsers.mockImplementation(() => { throw new Error("boom"); })],
    ["rejects", () => notifyUsers.mockRejectedValue(new Error("boom"))],
    ["never finishes", () => notifyUsers.mockReturnValue(new Promise(() => {}))],
  ])("is not held up or broken when the pop-up %s", async (_label, breakIt) => {
    mockPrisma.staff.findMany.mockResolvedValue(staffRows(3));
    breakIt();
    await expect(deliverNotice({ ...NOTICE, recipientType: "teachers" })).resolves.toEqual({ teachers: 1, students: 0, parents: 0 });
  });
});

describe("what the pop-up says", () => {
  it("shows the notice as written even with details off: it is addressed to everybody it goes to", async () => {
    mockPrisma.staff.findMany.mockResolvedValue(staffRows(3));
    await deliverNotice({ ...NOTICE, recipientType: "teachers" });
    expect(notifyUsers.mock.calls[0][2]).toMatchObject({ title: "School resumes", body: "Resumption is on Monday 5 January at 8am." });
  });

  it("gives two notices two pop-ups (one tag each) rather than the second replacing the first", async () => {
    mockPrisma.staff.findMany.mockResolvedValue(staffRows(3));
    await deliverNotice({ ...NOTICE, recipientType: "teachers", broadcastId: 9 });
    await deliverNotice({ ...NOTICE, recipientType: "teachers", broadcastId: 10 });
    expect(notifyUsers.mock.calls.map((call) => call[2].tag)).toEqual(["notice-9", "notice-10"]);
  });
});

describe("POST /api/admin/broadcasts (createBroadcast)", () => {
  const response = () => {
    const res = { status: jest.fn(), json: jest.fn() };
    res.status.mockReturnValue(res);
    return res;
  };
  const request = (body) => ({ user: { id: 2 }, schoolId: 7, body: { title: "School resumes", message: "Monday at 8am.", category: "event", recipientType: "all", sendSms: false, ...body } });

  beforeEach(() => {
    mockPrisma.student.count.mockResolvedValue(30);
    mockPrisma.staff.count.mockResolvedValue(4);
    mockPrisma.broadcast.create.mockResolvedValue({ id: 9, title: "School resumes" });
  });

  it("delivers the notice in-app once it is saved, using the broadcast's own id, and then answers", async () => {
    const order = [];
    mockPrisma.broadcast.create.mockImplementation(async () => {
      order.push("saved");
      return { id: 9 };
    });
    const deliver = jest.spyOn(NoticeDelivery, "deliverNotice").mockImplementation(async () => {
      order.push("delivered");
      return { teachers: 4, students: 30, parents: 20 };
    });
    const req = request({});
    const res = response();
    res.json.mockImplementation(() => order.push("answered"));

    await NoticeController.createBroadcast(req, res, jest.fn());

    expect(deliver).toHaveBeenCalledWith({ schoolId: 7, recipientType: "all", title: "School resumes", message: "Monday at 8am.", broadcastId: 9, req });
    expect(order).toEqual(["saved", "delivered", "answered"]);
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it("is not harmed when delivering in-app fails: the notice is still sent", async () => {
    // deliverNotice itself never throws, but if anything about it ever did, the admin must not see a failed send for a saved notice.
    mockPrisma.staff.findMany.mockRejectedValue(new Error("db down"));
    mockPrisma.student.findMany.mockRejectedValue(new Error("db down"));
    const res = response();
    const next = jest.fn();

    await NoticeController.createBroadcast(request({}), res, next);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(next).not.toHaveBeenCalled();
  });

  it("delivers nothing when the notice itself is refused", async () => {
    const deliver = jest.spyOn(NoticeDelivery, "deliverNotice");
    const res = response();

    await NoticeController.createBroadcast(request({ sendSms: true, recipientType: "students" }), res, jest.fn());
    await NoticeController.createBroadcast(request({ title: "" }), res, jest.fn());

    expect(res.status.mock.calls.map((call) => call[0])).toEqual([400, 400]);
    expect(mockPrisma.broadcast.create).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });
});
