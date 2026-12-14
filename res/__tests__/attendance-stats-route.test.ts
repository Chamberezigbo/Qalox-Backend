// GET /attendance/stats: the day's counters at the top of the attendance page.
// This walks the real router. It proves the route is reached by its own handler, because Express
// hands a request to the FIRST route that matches and a parameter route registered ahead of it
// would take "stats" for its value, and that it carries the same gate as the two attendance
// routes it sits beside: sign-in, the staff.manage permission, and then the school, in that order.
jest.mock("../util/prisma", () => ({}));
jest.mock("../util/getSchoolLockStatus", () => ({ getSchoolLockStatus: jest.fn() }));
jest.mock("../util/schoolSuspension", () => ({ isSchoolSuspended: jest.fn(), SCHOOL_SUSPENDED_MESSAGE: "x", ACCOUNT_SUSPENDED_MESSAGE: "y" }));

const express = require("express");
const auth = require("../middleware/authenticateSuperAdmin");
const router = require("../routes/admin/admin");
const attendanceOverview = require("../controller/admin/AttendanceOverviewController");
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

const PATH = "/attendance/stats";
const SIBLINGS = [
  { path: "/attendance/teachers", handler: attendanceOverview.listTeachers },
  { path: "/attendance/broadsheet", handler: attendanceOverview.broadsheet },
];

describe(`GET ${PATH}`, () => {
  it("is registered once, and its own handler is the one that answers it", () => {
    expect(registered("get", PATH)).toHaveLength(1);
    expect(typeof attendanceOverview.stats).toBe("function");
    expect(answering("get", PATH)?.route?.path).toBe(PATH);
    expect(lastHandler(answering("get", PATH))).toBe(attendanceOverview.stats);
  });

  it("is not taken by a route registered before it: nothing else answers this path first", () => {
    const answeringIndex = layers.indexOf(answering("get", PATH) as Layer);
    const ahead = layers
      .slice(0, answeringIndex)
      .filter((layer) => layer.route?.methods.get && layer.match(PATH))
      .map((layer) => layer.route!.path);

    expect(answeringIndex).toBeGreaterThan(-1);
    expect(ahead).toEqual([]);
  });

  it("signs the admin in, checks the permission, then attaches the school, and only then runs", () => {
    const handlers = handlersOf(answering("get", PATH));
    expect(handlers).toHaveLength(4);
    expect(handlers[0]).toBe(auth.authenticateSchoolLevelAdmin);
    // The permission is checked before the school is attached, so the campus list is narrowed
    // to the campuses where staff.manage is held.
    expect(handlers[1].isPermissionGate).toBe(true);
    expect(handlers[2]).toBe(auth.attachSchoolId);
    expect(handlers[3]).toBe(attendanceOverview.stats);
  });

  it(`lets a sub-admin through only with "${PERMISSIONS.STAFF_MANAGE}"`, () => {
    const gate = handlersOf(answering("get", PATH))[1];

    const allowed = tryGate(gate, subAdmin(PERMISSIONS.STAFF_MANAGE));
    expect(allowed.allowed).toBe(true);
    expect(allowed.req.requiredPermissions).toEqual([PERMISSIONS.STAFF_MANAGE]);

    const others = [
      subAdmin(PERMISSIONS.STUDENTS_MANAGE),
      subAdmin(PERMISSIONS.STAFF_ATTENDANCE_MANAGE),
      subAdmin(PERMISSIONS.FEES_MANAGE, PERMISSIONS.CLASSES_MANAGE),
      subAdmin(),
    ];
    for (const user of others) {
      const refused = tryGate(gate, user);
      expect(refused.allowed).toBe(false);
      expect(refused.status).toBe(403);
    }
  });

  it("always lets a head admin through, and turns away anyone who is not an admin", () => {
    const gate = handlersOf(answering("get", PATH))[1];
    for (const user of headAdmins) expect(tryGate(gate, user).allowed).toBe(true);
    expect(tryGate(gate, { role: "teacher" }).status).toBe(403);
    expect(tryGate(gate, {}).status).toBe(403);
  });

  describe.each(SIBLINGS)("gates exactly like GET $path, the attendance page's other route", ({ path }) => {
    it("takes the same sign-in step and the same school step", () => {
      const mine = handlersOf(answering("get", PATH));
      const theirs = handlersOf(answering("get", path));
      expect(mine[0]).toBe(theirs[0]);
      expect(mine[2]).toBe(theirs[2]);
    });

    it("lets in and turns away the same admins, with the same status", () => {
      const gate = handlersOf(answering("get", PATH))[1];
      const siblingGate = handlersOf(answering("get", path))[1];
      const everyone = [
        subAdmin(PERMISSIONS.STAFF_MANAGE),
        subAdmin(PERMISSIONS.STAFF_MANAGE, PERMISSIONS.STAFF_ATTENDANCE_MANAGE),
        subAdmin(PERMISSIONS.STAFF_ATTENDANCE_MANAGE),
        subAdmin(PERMISSIONS.STUDENTS_MANAGE),
        subAdmin(),
        ...headAdmins,
        { role: "teacher" },
      ];
      for (const user of everyone) {
        const same = tryGate(siblingGate, user);
        const mine = tryGate(gate, user);
        expect([mine.allowed, mine.status, mine.req.requiredPermissions]).toEqual([same.allowed, same.status, same.req.requiredPermissions]);
      }
    });
  });
});

describe("registration order", () => {
  it("leaves the two attendance routes that were already there answering with their own handlers", () => {
    for (const { path, handler } of SIBLINGS) {
      expect(typeof handler).toBe("function");
      expect(registered("get", path)).toHaveLength(1);
      expect(answering("get", path)?.route?.path).toBe(path);
      expect(lastHandler(answering("get", path))).toBe(handler);
      expect(handler).not.toBe(attendanceOverview.stats);
    }
  });

  it("would notice if a parameter route were registered ahead of it", () => {
    // The same kind of pair registered the wrong way round: the parameter route wins.
    const takeAll = () => undefined;
    const stats = () => undefined;

    const wrong = express.Router();
    wrong.get("/attendance/:what", takeAll);
    wrong.get(PATH, stats);
    expect(lastHandler(answeringLayer(wrong.stack, "get", PATH))).toBe(takeAll);

    const right = express.Router();
    right.get(PATH, stats);
    right.get("/attendance/:what", takeAll);
    expect(lastHandler(answeringLayer(right.stack, "get", PATH))).toBe(stats);
    expect(lastHandler(answeringLayer(right.stack, "get", "/attendance/other"))).toBe(takeAll);
  });
});

export {};
