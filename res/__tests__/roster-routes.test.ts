// The four routes that sit beside the student and staff lists:
//   GET /students/stats   GET /students/export   GET /staff/stats   GET /staff/export
// This walks the real router. It proves each one is reached by its own handler, because
// Express hands a request to the FIRST route that matches and GET /staff/:staffId would
// take "stats" and "export" for a staff id if it came first, and that each carries the
// same gate as the list it belongs to: sign-in, the permission, and the school.
jest.mock("../util/prisma", () => ({}));
jest.mock("../util/getSchoolLockStatus", () => ({ getSchoolLockStatus: jest.fn() }));
jest.mock("../util/schoolSuspension", () => ({ isSchoolSuspended: jest.fn(), SCHOOL_SUSPENDED_MESSAGE: "x", ACCOUNT_SUSPENDED_MESSAGE: "y" }));

const express = require("express");
const auth = require("../middleware/authenticateSuperAdmin");
const router = require("../routes/admin/admin");
const studentRoster = require("../controller/admin/StudentRosterController");
const staffRoster = require("../controller/admin/StaffRosterController");
const { getStudentDetails, getSingleStudent } = require("../controller/admin/StudentController");
const { getAllStaff, getStaffDetails } = require("../controller/admin/StaffController");
const { PERMISSIONS } = require("../util/permissions");

type Handler = (...args: unknown[]) => unknown;
type Gate = Handler & { isPermissionGate?: boolean };
type Layer = {
  route?: { path: string; methods: Record<string, boolean>; stack: { handle: Gate }[] };
  match: (path: string) => boolean;
};

// The route that would answer `method path`: the first one, in the order they were registered,
// whose path matches. This is what Express does, using the same matching.
const answeringLayer = (stack: Layer[], method: string, path: string) =>
  stack.find((layer) => layer.route && layer.route.methods[method] && layer.match(path));
const handlersOf = (layer: Layer | undefined) => (layer?.route?.stack ?? []).map((entry) => entry.handle);
const lastHandler = (layer: Layer | undefined) => handlersOf(layer).slice(-1)[0];

const layers = router.stack as Layer[];
const answering = (method: string, path: string) => answeringLayer(layers, method, path);
const registered = (method: string, path: string) =>
  layers.filter((layer) => layer.route && layer.route.path === path && layer.route.methods[method]);

// Runs a permission gate for one kind of admin and says whether it let them through.
const tryGate = (gate: Gate, user: object) => {
  const req: { user: object; requiredPermissions?: string[] } = { user };
  const next = jest.fn();
  gate(req, {}, next);
  const error = next.mock.calls[0]?.[0];
  return { allowed: next.mock.calls.length === 1 && error === undefined, status: error?.statusCode, req };
};

const subAdmin = (...permissions: string[]) => ({ role: "sub_admin", permissions: JSON.stringify(permissions) });
const headAdmins = [{ role: "school_admin" }, { role: "super_admin" }];

const NEW_ROUTES = [
  { path: "/students/stats", needs: PERMISSIONS.STUDENTS_MANAGE, other: PERMISSIONS.STAFF_MANAGE, handler: studentRoster.getStudentStats, list: "/students" },
  { path: "/students/export", needs: PERMISSIONS.STUDENTS_MANAGE, other: PERMISSIONS.STAFF_MANAGE, handler: studentRoster.exportStudents, list: "/students" },
  { path: "/staff/stats", needs: PERMISSIONS.STAFF_MANAGE, other: PERMISSIONS.STUDENTS_MANAGE, handler: staffRoster.getStaffStats, list: "/staff" },
  { path: "/staff/export", needs: PERMISSIONS.STAFF_MANAGE, other: PERMISSIONS.STUDENTS_MANAGE, handler: staffRoster.exportStaff, list: "/staff" },
];

describe.each(NEW_ROUTES)("GET $path", ({ path, needs, other, handler, list }) => {
  it("is registered once, and its handler is the one that answers it", () => {
    expect(registered("get", path)).toHaveLength(1);
    expect(typeof handler).toBe("function");
    expect(lastHandler(answering("get", path))).toBe(handler);
    expect(answering("get", path)?.route?.path).toBe(path);
  });

  it("signs the admin in, checks the permission, then attaches the school, and only then runs", () => {
    const handlers = handlersOf(answering("get", path));
    expect(handlers).toHaveLength(4);
    expect(handlers[0]).toBe(auth.authenticateSchoolLevelAdmin);
    expect(handlers[1].isPermissionGate).toBe(true);
    expect(handlers[2]).toBe(auth.attachSchoolId);
    expect(handlers[3]).toBe(handler);
  });

  it(`lets a sub-admin through only with "${needs}"`, () => {
    const gate = handlersOf(answering("get", path))[1];

    const allowed = tryGate(gate, subAdmin(needs));
    expect(allowed.allowed).toBe(true);
    // attachSchoolId narrows a restricted admin's campuses to where this permission is held.
    expect(allowed.req.requiredPermissions).toEqual([needs]);

    for (const user of [subAdmin(other), subAdmin(), subAdmin(PERMISSIONS.FEES_MANAGE, PERMISSIONS.CLASSES_MANAGE)]) {
      const refused = tryGate(gate, user);
      expect(refused.allowed).toBe(false);
      expect(refused.status).toBe(403);
    }
  });

  it("always lets a head admin through, and turns away anyone who is not an admin", () => {
    const gate = handlersOf(answering("get", path))[1];
    for (const user of headAdmins) expect(tryGate(gate, user).allowed).toBe(true);
    expect(tryGate(gate, { role: "teacher" }).status).toBe(403);
  });

  it(`gates exactly like GET ${list}, the list it belongs to`, () => {
    const gate = handlersOf(answering("get", path))[1];
    const listGate = handlersOf(answering("get", list))[1];
    const everyone = [
      subAdmin(PERMISSIONS.STUDENTS_MANAGE),
      subAdmin(PERMISSIONS.STAFF_MANAGE),
      subAdmin(PERMISSIONS.STUDENTS_MANAGE, PERMISSIONS.STAFF_MANAGE),
      subAdmin(),
      ...headAdmins,
      { role: "teacher" },
    ];
    for (const user of everyone) {
      const same = tryGate(listGate, user);
      const mine = tryGate(gate, user);
      expect([mine.allowed, mine.status]).toEqual([same.allowed, same.status]);
    }
    // The sign-in step is the list's too.
    expect(handlersOf(answering("get", path))[0]).toBe(handlersOf(answering("get", list))[0]);
  });
});

describe("registration order", () => {
  it("answers /staff/stats and /staff/export before /staff/:staffId can take them for an id", () => {
    const paths = layers.filter((layer) => layer.route?.methods.get).map((layer) => layer.route!.path);
    const byId = paths.indexOf("/staff/:staffId");

    expect(byId).toBeGreaterThan(-1);
    expect(paths.indexOf("/staff/stats")).toBeGreaterThan(-1);
    expect(paths.indexOf("/staff/stats")).toBeLessThan(byId);
    expect(paths.indexOf("/staff/export")).toBeGreaterThan(-1);
    expect(paths.indexOf("/staff/export")).toBeLessThan(byId);
  });

  it("sends GET /staff/stats and GET /staff/export to their own handlers, not to the staff-by-id one", () => {
    expect(lastHandler(answering("get", "/staff/stats"))).toBe(staffRoster.getStaffStats);
    expect(lastHandler(answering("get", "/staff/export"))).toBe(staffRoster.exportStaff);
    expect(lastHandler(answering("get", "/staff/stats"))).not.toBe(getStaffDetails);
    expect(lastHandler(answering("get", "/staff/export"))).not.toBe(getStaffDetails);
  });

  it("sends GET /students/stats and GET /students/export to their own handlers", () => {
    expect(lastHandler(answering("get", "/students/stats"))).toBe(studentRoster.getStudentStats);
    expect(lastHandler(answering("get", "/students/export"))).toBe(studentRoster.exportStudents);
  });

  it("leaves the routes that were already there answering as before", () => {
    expect(lastHandler(answering("get", "/staff"))).toBe(getAllStaff);
    expect(lastHandler(answering("get", "/staff/12"))).toBe(getStaffDetails);
    expect(answering("get", "/staff/12")?.route?.path).toBe("/staff/:staffId");
    expect(lastHandler(answering("get", "/students"))).toBe(getStudentDetails);
    expect(lastHandler(answering("get", "/student/5"))).toBe(getSingleStudent);
  });

  it("leaves a staff member's PATCH and DELETE on /staff/:staffId alone", () => {
    expect(answering("patch", "/staff/12")?.route?.path).toBe("/staff/:staffId");
    expect(answering("delete", "/staff/12")?.route?.path).toBe("/staff/:staffId");
  });

  it("would notice if the order were wrong", () => {
    // The same two routes registered the wrong way round: the by-id route wins.
    const wrong = express.Router();
    const byId = () => undefined;
    const stats = () => undefined;
    wrong.get("/staff/:staffId", byId);
    wrong.get("/staff/stats", stats);
    expect(lastHandler(answeringLayer(wrong.stack, "get", "/staff/stats"))).toBe(byId);

    const right = express.Router();
    right.get("/staff/stats", stats);
    right.get("/staff/:staffId", byId);
    expect(lastHandler(answeringLayer(right.stack, "get", "/staff/stats"))).toBe(stats);
    expect(lastHandler(answeringLayer(right.stack, "get", "/staff/12"))).toBe(byId);
  });
});

export {};
