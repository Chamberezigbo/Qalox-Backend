// The two read-only count routes behind the Subjects and Scheme of Work pages:
//   GET /subjects/stats        GET /scheme-of-work/stats
// This walks the real router. Express hands a request to the FIRST route whose path matches, and
// GET /scheme-of-work/:id would take "stats" for a scheme's id if it were registered first, so each
// route is proved to be answered by its own handler. Each also carries the gate of the list it sits
// beside: sign-in, the permission, then the school and its campuses.
jest.mock("../util/prisma", () => ({}));
jest.mock("../util/getSchoolLockStatus", () => ({ getSchoolLockStatus: jest.fn() }));
jest.mock("../util/schoolSuspension", () => ({ isSchoolSuspended: jest.fn(), SCHOOL_SUSPENDED_MESSAGE: "x", ACCOUNT_SUSPENDED_MESSAGE: "y" }));

const express = require("express");
const auth = require("../middleware/authenticateSuperAdmin");
const router = require("../routes/admin/admin");
const subjectController = require("../controller/admin/SubjectController");
const schemeController = require("../controller/admin/SchemeOfWorkController");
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
const matchingPaths = (method: string, path: string) =>
  layers.filter((layer) => layer.route && layer.route.methods[method] && layer.match(path)).map((layer) => layer.route!.path);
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
// A campus-restricted sub-admin whose permission comes from the campus they were given, not their global list.
const campusSubAdmin = (...permissions: string[]) => ({
  role: "sub_admin",
  permissions: JSON.stringify([]),
  campusAccess: [{ campusId: 1, permissions: JSON.stringify(permissions) }],
});
const headAdmins = [{ role: "school_admin" }, { role: "super_admin" }];

const NEW_ROUTES = [
  {
    path: "/subjects/stats",
    list: "/subjects",
    handler: subjectController.getSubjectStats,
    // Any one of these lets a sub-admin in; attachSchoolId then narrows their campuses to where it is held.
    keys: [PERMISSIONS.SUBJECTS_MANAGE],
    notEnough: [PERMISSIONS.SCHEME_OF_WORK_MANAGE, PERMISSIONS.CLASSES_MANAGE, PERMISSIONS.STAFF_MANAGE],
  },
  {
    path: "/scheme-of-work/stats",
    list: "/scheme-of-work",
    handler: schemeController.getSchemeOfWorkStats,
    keys: [PERMISSIONS.SCHEME_OF_WORK_MANAGE, PERMISSIONS.CLASSES_MANAGE],
    notEnough: [PERMISSIONS.SUBJECTS_MANAGE, PERMISSIONS.STUDENTS_MANAGE, PERMISSIONS.FEES_MANAGE],
  },
];

describe.each(NEW_ROUTES)("GET $path", ({ path, list, handler, keys, notEnough }) => {
  it("is registered once, and its own handler is the one that answers it", () => {
    expect(registered("get", path)).toHaveLength(1);
    expect(typeof handler).toBe("function");
    expect(answering("get", path)?.route?.path).toBe(path);
    expect(lastHandler(answering("get", path))).toBe(handler);
  });

  it("signs the admin in, checks the permission, then attaches the school, and only then runs", () => {
    const handlers = handlersOf(answering("get", path));

    expect(handlers).toHaveLength(4);
    expect(handlers[0]).toBe(auth.authenticateSchoolLevelAdmin);
    expect(handlers[1].isPermissionGate).toBe(true);
    // After the permission gate, so the campuses are narrowed to where that permission is held.
    expect(handlers[2]).toBe(auth.attachSchoolId);
    expect(handlers[3]).toBe(handler);
  });

  it.each(keys)("lets a sub-admin through with just %s, and remembers what it asked for", (key) => {
    const gate = handlersOf(answering("get", path))[1];

    const result = tryGate(gate, subAdmin(key));

    expect(result.allowed).toBe(true);
    // attachSchoolId reads this to narrow a restricted admin's campuses to where the permission is held.
    expect(result.req.requiredPermissions).toEqual(keys);
  });

  it("turns away a sub-admin who holds only other permissions, or none", () => {
    const gate = handlersOf(answering("get", path))[1];

    for (const user of [...notEnough.map((key) => subAdmin(key)), subAdmin(...notEnough), subAdmin()]) {
      const result = tryGate(gate, user);
      expect(result.allowed).toBe(false);
      expect(result.status).toBe(403);
    }
  });

  it("always lets a head admin through, and turns away anyone who is not an admin", () => {
    const gate = handlersOf(answering("get", path))[1];

    for (const user of headAdmins) expect(tryGate(gate, user).allowed).toBe(true);
    expect(tryGate(gate, { role: "teacher" }).status).toBe(403);
    expect(tryGate(gate, {}).status).toBe(403);
  });

  it(`gates exactly like GET ${list}, the list it belongs to`, () => {
    const gate = handlersOf(answering("get", path))[1];
    const listGate = handlersOf(answering("get", list))[1];
    const everyone = [
      subAdmin(PERMISSIONS.SUBJECTS_MANAGE),
      subAdmin(PERMISSIONS.SCHEME_OF_WORK_MANAGE),
      subAdmin(PERMISSIONS.CLASSES_MANAGE),
      subAdmin(PERMISSIONS.STUDENTS_MANAGE),
      subAdmin(PERMISSIONS.SUBJECTS_MANAGE, PERMISSIONS.SCHEME_OF_WORK_MANAGE),
      subAdmin(),
      campusSubAdmin(PERMISSIONS.SUBJECTS_MANAGE),
      campusSubAdmin(PERMISSIONS.CLASSES_MANAGE),
      campusSubAdmin(PERMISSIONS.SCHEME_OF_WORK_MANAGE),
      campusSubAdmin(PERMISSIONS.FEES_MANAGE),
      ...headAdmins,
      { role: "teacher" },
    ];

    for (const user of everyone) {
      const same = tryGate(listGate, user);
      const mine = tryGate(gate, user);
      expect([mine.allowed, mine.status, mine.req.requiredPermissions]).toEqual([same.allowed, same.status, same.req.requiredPermissions]);
    }
    // The sign-in step is the list's too.
    expect(handlersOf(answering("get", path))[0]).toBe(handlersOf(answering("get", list))[0]);
  });

  it("only reads: nothing else is answered on this path", () => {
    for (const method of ["post", "put", "patch"]) expect(answering(method, path)).toBeUndefined();
  });
});

describe("registration order", () => {
  it("answers /scheme-of-work/stats before /scheme-of-work/:id can take it for a scheme's id", () => {
    const paths = layers.filter((layer) => layer.route?.methods.get).map((layer) => layer.route!.path);
    const byId = paths.indexOf("/scheme-of-work/:id");

    expect(byId).toBeGreaterThan(-1);
    expect(paths.indexOf("/scheme-of-work/stats")).toBeGreaterThan(-1);
    expect(paths.indexOf("/scheme-of-work/stats")).toBeLessThan(byId);
  });

  it("really is a collision: /scheme-of-work/:id matches 'stats' too, and the stats route is the first of the two", () => {
    expect(matchingPaths("get", "/scheme-of-work/stats")).toEqual(["/scheme-of-work/stats", "/scheme-of-work/:id"]);
  });

  it("sends GET /scheme-of-work/stats to its own handler, not to the scheme-by-id one", () => {
    expect(lastHandler(answering("get", "/scheme-of-work/stats"))).toBe(schemeController.getSchemeOfWorkStats);
    expect(lastHandler(answering("get", "/scheme-of-work/stats"))).not.toBe(schemeController.getSchemeOfWork);
  });

  it("lets nothing else take GET /subjects/stats", () => {
    // No parameter route registered earlier, or later, matches it: its own is the only one.
    expect(matchingPaths("get", "/subjects/stats")).toEqual(["/subjects/stats"]);
  });

  it("leaves the scheme-of-work routes that were already there answering as before", () => {
    expect(lastHandler(answering("get", "/scheme-of-work"))).toBe(schemeController.listSchemesOfWork);
    expect(lastHandler(answering("get", "/scheme-of-work/terms"))).toBe(schemeController.listTermsForSchemes);
    expect(lastHandler(answering("get", "/scheme-of-work/12"))).toBe(schemeController.getSchemeOfWork);
    expect(answering("get", "/scheme-of-work/12")?.route?.path).toBe("/scheme-of-work/:id");
    expect(lastHandler(answering("post", "/scheme-of-work"))).toBe(schemeController.uploadSchemeOfWork);
    expect(lastHandler(answering("delete", "/scheme-of-work/12"))).toBe(schemeController.deleteSchemeOfWork);
  });

  it("leaves the subject routes that were already there answering as before", () => {
    expect(lastHandler(answering("get", "/subjects"))).toBe(subjectController.getAllSubjects);
    expect(lastHandler(answering("post", "/subject/create"))).toBe(subjectController.createSubject);
    expect(lastHandler(answering("put", "/subject/4"))).toBe(subjectController.editSubject);
    expect(lastHandler(answering("delete", "/subject/4"))).toBe(subjectController.deleteSubject);
  });

  it("would notice if the order were wrong", () => {
    // The same two routes registered the wrong way round: the by-id route wins.
    const wrong = express.Router();
    const byId = () => undefined;
    const stats = () => undefined;
    wrong.get("/scheme-of-work/:id", byId);
    wrong.get("/scheme-of-work/stats", stats);
    expect(lastHandler(answeringLayer(wrong.stack, "get", "/scheme-of-work/stats"))).toBe(byId);

    const right = express.Router();
    right.get("/scheme-of-work/stats", stats);
    right.get("/scheme-of-work/:id", byId);
    expect(lastHandler(answeringLayer(right.stack, "get", "/scheme-of-work/stats"))).toBe(stats);
    expect(lastHandler(answeringLayer(right.stack, "get", "/scheme-of-work/12"))).toBe(byId);
  });
});

export {};
