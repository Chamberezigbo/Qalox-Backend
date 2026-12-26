// A student's notification bell belongs to that student alone.
//
// The bug these tests guard against lived in the wiring, so they run the REAL student router with REAL
// tokens. That router has a file-wide sign-in which accepts a token of ANY role. The bell then read
// req.user.studentId, which is undefined for an admin, teacher, parent or marketer token, and Prisma drops a
// filter whose value is undefined, so "recipientId = undefined" became "no filter at all": any signed-in
// person could list, or mark as read, every student's notifications in every school.
process.env.JWT_SECRET = "student-notifications-test-secret";

jest.mock("../util/prisma", () => ({
  userNotification: { findMany: jest.fn(), count: jest.fn(), updateMany: jest.fn() },
}));
jest.mock("../util/getSchoolLockStatus", () => ({ getSchoolLockStatus: jest.fn() }));
jest.mock("../util/schoolSuspension", () => ({
  isSchoolSuspended: jest.fn(),
  SCHOOL_SUSPENDED_MESSAGE: "School suspended",
  ACCOUNT_SUSPENDED_MESSAGE: "Account suspended",
}));

const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const prisma = require("../util/prisma");
const { isSchoolSuspended } = require("../util/schoolSuspension");
const notificationController = require("../controller/NotificationController");
const notificationService = require("../Services/NotificationService");
const studentRouter = require("../routes/student");

const queries = prisma.userNotification;

const sign = (payload) => jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "1h" });

// One token for each kind of person who can sign in, shaped the way the real logins make them.
const TOKENS = {
  student: sign({ studentId: 7, schoolId: 1, role: "student" }),
  schoolAdmin: sign({ id: 3, role: "school_admin" }),
  subAdmin: sign({ id: 4, role: "sub_admin" }),
  teacher: sign({ staffId: 5, schoolId: 1, role: "teacher" }),
  parent: sign({ parentId: 9, role: "parent" }),
  marketer: sign({ id: 11, email: "marketer@example.com", role: "marketer" }),
  platformSuperAdmin: sign({ id: 1, role: "platform_super_admin" }),
  // The real login never makes this one. It must still never mean "everybody".
  studentWithoutId: sign({ schoolId: 1, role: "student" }),
};
const NOT_STUDENTS = ["schoolAdmin", "subAdmin", "teacher", "parent", "marketer", "platformSuperAdmin"];

const ROUTES = [
  { name: "list", method: "GET", path: "/notifications" },
  { name: "mark one read", method: "PATCH", path: "/notifications/12/read" },
  { name: "mark all read", method: "PATCH", path: "/notifications/read-all" },
];

const nothingWasTouched = () =>
  queries.findMany.mock.calls.length === 0 &&
  queries.count.mock.calls.length === 0 &&
  queries.updateMany.mock.calls.length === 0;

let server;
let baseUrl;

beforeAll(async () => {
  const app = express();
  app.use("/api/student", studentRouter);
  // The real app's error handler answers with the error's status. This one does the same, and stays quiet
  // when something already answered.
  app.use((err, req, res, next) => {
    if (res.headersSent) return;
    res.status(err.statusCode || 500).json({ message: err.message });
  });
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/student`;
});

afterAll(async () => {
  if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  jest.clearAllMocks();
  isSchoolSuspended.mockResolvedValue(false);
  queries.findMany.mockResolvedValue([]);
  queries.count.mockResolvedValue(0);
  queries.updateMany.mockResolvedValue({ count: 1 });
});

const call = (method, path, token) =>
  new Promise((resolve, reject) => {
    const request = http.request(
      `${baseUrl}${path}`,
      { method, agent: false, headers: token ? { Authorization: `Bearer ${token}` } : {} },
      (response) => {
        let raw = "";
        response.on("data", (chunk) => (raw += chunk));
        response.on("end", () => {
          let body = null;
          try {
            body = JSON.parse(raw);
          } catch (err) {
            /* not JSON */
          }
          resolve({ status: response.statusCode, body });
        });
      }
    );
    request.on("error", reject);
    request.end();
  });

describe("a student's own bell", () => {
  it("lists only that student's notifications, and counts only theirs", async () => {
    const { status } = await call("GET", "/notifications", TOKENS.student);

    expect(status).toBe(200);
    expect(queries.findMany).toHaveBeenCalledTimes(1);
    expect(queries.findMany.mock.calls[0][0].where).toEqual({ recipientType: "student", recipientId: 7 });
    expect(queries.count).toHaveBeenCalledTimes(2);
    for (const [args] of queries.count.mock.calls) {
      expect(args.where).toMatchObject({ recipientType: "student", recipientId: 7 });
    }
  });

  it("marks one notification as read only when it is that student's", async () => {
    const { status } = await call("PATCH", "/notifications/12/read", TOKENS.student);

    expect(status).toBe(200);
    expect(queries.updateMany).toHaveBeenCalledWith({
      where: { id: 12, recipientType: "student", recipientId: 7 },
      data: { isRead: true },
    });
  });

  it("answers 404 when none of that student's notifications matched", async () => {
    queries.updateMany.mockResolvedValue({ count: 0 });

    const { status } = await call("PATCH", "/notifications/12/read", TOKENS.student);

    expect(status).toBe(404);
  });

  it("marks everything as read only for that student", async () => {
    const { status } = await call("PATCH", "/notifications/read-all", TOKENS.student);

    expect(status).toBe(200);
    expect(queries.updateMany).toHaveBeenCalledWith({
      where: { recipientType: "student", recipientId: 7, isRead: false },
      data: { isRead: true },
    });
  });
});

describe.each(ROUTES)("$name ($method $path)", ({ method, path }) => {
  it.each(NOT_STUDENTS)("refuses a %s token with 403, without touching a single notification", async (who) => {
    const { status } = await call(method, path, TOKENS[who]);

    expect(status).toBe(403);
    expect(nothingWasTouched()).toBe(true);
  });

  it("refuses a student token that has no studentId, without touching a single notification", async () => {
    const { status } = await call(method, path, TOKENS.studentWithoutId);

    expect(status).toBe(403);
    expect(nothingWasTouched()).toBe(true);
  });

  it("refuses a token signed with some other secret", async () => {
    const forged = jwt.sign({ studentId: 7, schoolId: 1, role: "student" }, "not-the-real-secret");

    const { status } = await call(method, path, forged);

    expect(status).toBe(401);
    expect(nothingWasTouched()).toBe(true);
  });

  it("is closed to a student whose school is suspended, like the rest of the student API", async () => {
    isSchoolSuspended.mockResolvedValue(true);

    const { status, body } = await call(method, path, TOKENS.student);

    expect(status).toBe(403);
    expect(body.code).toBe("SCHOOL_SUSPENDED");
    expect(nothingWasTouched()).toBe(true);
  });
});

describe("the shared handlers never run without a real recipient id", () => {
  const fakeResponse = () => {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
  };
  // Where each mount of the controller looks for the caller's id.
  const requestWith = {
    admin: (id) => ({ user: { id }, query: {}, params: { id: "5" } }),
    teacher: (id) => ({ staffId: id, query: {}, params: { id: "5" } }),
    student: (id) => ({ studentId: id, query: {}, params: { id: "5" } }),
  };
  // Wrapped one by one, so jest does not read [] as "a row with no values".
  const NOT_AN_ID = [undefined, null, 0, -3, 2.5, NaN, "abc", "", "  ", {}, [], true].map((value) => [value]);

  describe.each(["admin", "teacher", "student"])("%s mount", (role) => {
    describe.each(["list", "markRead", "markAllRead"])("%s", (handler) => {
      it.each(NOT_AN_ID)("answers 403 and asks the database nothing when the id is %p", async (id) => {
        const res = fakeResponse();
        const next = jest.fn();

        await notificationController[role][handler](requestWith[role](id), res, next);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(next).not.toHaveBeenCalled();
        expect(nothingWasTouched()).toBe(true);
      });
    });
  });

  it("also answers 403 when the sign-in step left no user on the request at all", async () => {
    const res = fakeResponse();

    await notificationController.admin.list({ query: {}, params: {} }, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    expect(nothingWasTouched()).toBe(true);
  });

  it("still works for a real id on every mount", async () => {
    for (const role of ["admin", "teacher", "student"]) {
      queries.findMany.mockClear();
      const res = fakeResponse();

      await notificationController[role].list(requestWith[role](7), res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(queries.findMany.mock.calls[0][0].where).toEqual({ recipientType: role, recipientId: 7 });
    }
  });
});

describe("the service refuses a missing recipient, because Prisma would read it as 'everybody'", () => {
  const NOT_A_RECIPIENT_ID = [undefined, null, 0, -1, NaN, 1.5, "7"].map((value) => [value]);
  const NOT_A_RECIPIENT_TYPE = [undefined, null, ""].map((value) => [value]);

  it.each(NOT_A_RECIPIENT_ID)("recipientId %p", async (recipientId) => {
    await expect(notificationService.listNotifications({ recipientType: "student", recipientId })).rejects.toThrow(/recipient/);
    await expect(notificationService.markRead({ recipientType: "student", recipientId, notificationId: 1 })).rejects.toThrow(/recipient/);
    await expect(notificationService.markAllRead({ recipientType: "student", recipientId })).rejects.toThrow(/recipient/);
    expect(nothingWasTouched()).toBe(true);
  });

  it.each(NOT_A_RECIPIENT_TYPE)("recipientType %p", async (recipientType) => {
    await expect(notificationService.listNotifications({ recipientType, recipientId: 7 })).rejects.toThrow(/recipient/);
    await expect(notificationService.markRead({ recipientType, recipientId: 7, notificationId: 1 })).rejects.toThrow(/recipient/);
    await expect(notificationService.markAllRead({ recipientType, recipientId: 7 })).rejects.toThrow(/recipient/);
    expect(nothingWasTouched()).toBe(true);
  });

  it("still answers for a real recipient", async () => {
    await notificationService.listNotifications({ recipientType: "student", recipientId: 7 });

    expect(queries.findMany).toHaveBeenCalledTimes(1);
  });
});
