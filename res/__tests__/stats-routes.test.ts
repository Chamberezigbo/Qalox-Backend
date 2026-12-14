// The two read-only count endpoints, GET /results/stats and GET /classes/stats, as the real admin
// router registers them. A parameter route registered ahead of a literal path takes it first
// ("stats" read as an id), so this walks the router's stack the way Express does and checks which
// route a request would actually reach, and which guards stand in front of it.
jest.mock("../util/prisma", () => ({}));
jest.mock("../util/getSchoolLockStatus", () => ({ getSchoolLockStatus: jest.fn() }));
jest.mock("../util/schoolSuspension", () => ({ isSchoolSuspended: jest.fn(), SCHOOL_SUSPENDED_MESSAGE: "x", ACCOUNT_SUSPENDED_MESSAGE: "y" }));

type Handler = ((...args: unknown[]) => unknown) & { isPermissionGate?: boolean };
type Layer = {
  route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> };
  match: (path: string) => boolean;
};

const auth = require("../middleware/authenticateSuperAdmin");
const submissions = require("../controller/admin/ClassSubmissionController");
const classController = require("../controller/admin/ClassController");
const layers: Layer[] = require("../routes/admin/admin").stack;

// What Express does with a request: the first route, in the order they were registered, that
// matches the path and handles the method.
const resolve = (method: string, url: string) =>
  layers.find((l) => l.route && l.route.methods[method] && l.match(url))?.route;
const handlersOf = (method: string, url: string) => (resolve(method, url)?.stack ?? []).map((s) => s.handle);
const registered = (path: string) => layers.filter((l) => l.route && l.route.path === path);

const gateOf = (method: string, url: string): Handler => {
  const gate = handlersOf(method, url).find((h) => h.isPermissionGate);
  if (!gate) throw new Error(`${method.toUpperCase()} ${url} has no permission gate`);
  return gate;
};

// Runs a route's permission gate for one signed-in admin, as Express would.
const through = (gate: Handler, user: object) => {
  const req: { user: object; requiredPermissions?: string[] } = { user };
  const next = jest.fn();
  gate(req, {}, next);
  return { req, next };
};
const subAdmin = (...keys: string[]) => ({ role: "sub_admin", permissions: JSON.stringify(keys) });

describe("GET /results/stats", () => {
  it("is registered once, and only for GET", () => {
    expect(registered("/results/stats")).toHaveLength(1);
    expect(Object.keys(registered("/results/stats")[0].route!.methods)).toEqual(["get"]);
  });

  it("is reached by its own route, not taken as an id by an earlier GET /results/:param route", () => {
    expect(resolve("get", "/results/stats")?.path).toBe("/results/stats");

    // Every GET route that could take the path, in registration order: the first must be ours.
    const candidates = layers.filter((l) => l.route && l.route.methods.get && l.match("/results/stats")).map((l) => l.route!.path);
    expect(candidates[0]).toBe("/results/stats");
  });

  it("leaves the routes around it where they were", () => {
    expect(resolve("get", "/results")?.path).toBe("/results");
    expect(resolve("get", "/results/class-submissions")?.path).toBe("/results/class-submissions");
    expect(resolve("get", "/results/classes-without-teacher")?.path).toBe("/results/classes-without-teacher");
    expect(resolve("get", "/results/class-submissions/7")?.path).toBe("/results/class-submissions/:id");
  });

  it("runs authentication, then the permission gate, then the school and campus scope, then the handler", () => {
    const handlers = handlersOf("get", "/results/stats");

    expect(handlers).toHaveLength(4);
    expect(handlers[0]).toBe(auth.authenticateSchoolLevelAdmin);
    expect(handlers[1].isPermissionGate).toBe(true); // before attachSchoolId, so the campuses are narrowed to where it is held
    expect(handlers[2]).toBe(auth.attachSchoolId);
    expect(handlers[3]).toBe(submissions.stats);
  });

  describe("permission gate", () => {
    const gate = () => gateOf("get", "/results/stats");

    it("lets a sub-admin with results.manage, the key behind the queues these numbers count, in", () => {
      expect(through(gate(), subAdmin("results.manage")).next).toHaveBeenCalledWith();
    });

    // The counts say how many submissions sit in each queue — results.manage territory. A
    // results.generate holder sees the page, where the counters quietly show dashes instead.
    it("refuses a sub-admin with only results.generate", () => {
      const { next } = through(gate(), subAdmin("results.generate"));

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    });

    it("refuses a sub-admin who holds no results key, whatever else they hold", () => {
      const { next } = through(gate(), subAdmin("classes.manage", "students.manage", "fees.manage"));

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    });

    it("refuses a sub-admin with no permissions at all", () => {
      expect(through(gate(), subAdmin()).next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    });

    it("lets head admins in without any permission", () => {
      expect(through(gate(), { role: "school_admin" }).next).toHaveBeenCalledWith();
      expect(through(gate(), { role: "super_admin" }).next).toHaveBeenCalledWith();
    });

    it("refuses anyone who is not a school-level admin", () => {
      expect(through(gate(), { role: "teacher" }).next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    });

    it("tells attachSchoolId to narrow the campuses to where results.manage is held", () => {
      const { req } = through(gate(), subAdmin("results.manage"));

      expect(req.requiredPermissions).toEqual(["results.manage"]);
    });
  });
});

describe("GET /classes/stats", () => {
  it("is registered once, and only for GET", () => {
    expect(registered("/classes/stats")).toHaveLength(1);
    expect(Object.keys(registered("/classes/stats")[0].route!.methods)).toEqual(["get"]);
  });

  it("is reached by its own route, not taken as a class id by an earlier route", () => {
    expect(resolve("get", "/classes/stats")?.path).toBe("/classes/stats");

    const candidates = layers.filter((l) => l.route && l.route.methods.get && l.match("/classes/stats")).map((l) => l.route!.path);
    expect(candidates[0]).toBe("/classes/stats");
  });

  it("leaves the class routes around it where they were", () => {
    expect(resolve("get", "/classes")?.path).toBe("/classes");
    expect(resolve("delete", "/classes/7")?.path).toBe("/classes/:classId");
    expect(resolve("post", "/classes/create")?.path).toBe("/classes/create");
    expect(resolve("get", "/class-groups")?.path).toBe("/class-groups");
  });

  it("runs authentication, then the permission gate, then the school and campus scope, then the handler", () => {
    const handlers = handlersOf("get", "/classes/stats");

    expect(handlers).toHaveLength(4);
    expect(handlers[0]).toBe(auth.authenticateSchoolLevelAdmin);
    expect(handlers[1].isPermissionGate).toBe(true);
    expect(handlers[2]).toBe(auth.attachSchoolId);
    expect(handlers[3]).toBe(classController.getClassStats);
  });

  describe("permission gate", () => {
    const gate = () => gateOf("get", "/classes/stats");

    it("lets a sub-admin with classes.manage in, and asks for the campuses where it is held", () => {
      const { req, next } = through(gate(), subAdmin("classes.manage"));

      expect(next).toHaveBeenCalledWith();
      expect(req.requiredPermissions).toEqual(["classes.manage"]);
    });

    it("refuses a sub-admin who holds only the results keys: the two endpoints are gated apart on purpose", () => {
      expect(through(gate(), subAdmin("results.manage", "results.generate")).next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 403 })
      );
    });

    it("refuses a sub-admin who holds students.manage only (that key opens GET /class-groups, not the totals)", () => {
      expect(through(gate(), subAdmin("students.manage")).next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    });

    it("lets head admins in without any permission", () => {
      expect(through(gate(), { role: "school_admin" }).next).toHaveBeenCalledWith();
      expect(through(gate(), { role: "super_admin" }).next).toHaveBeenCalledWith();
    });
  });

  it("has the same gate as the Classes list it sits above", () => {
    // The strip above the Classes page may be seen by exactly those who may see the page.
    const requiredBy = (url: string) => through(gateOf("get", url), subAdmin("classes.manage")).req.requiredPermissions;

    expect(requiredBy("/classes/stats")).toEqual(requiredBy("/classes"));
  });
});

export {};
