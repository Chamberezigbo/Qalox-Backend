// The server must still start, and every pop-up function must stay harmless, where the pop-up settings are
// missing or the web-push package was never installed. Here the package "is not installed" and the push
// table is a trap: touching it, when pop-ups cannot run, would be a bug.
const mockTable = { reached: 0 };
jest.mock("../util/prisma", () => ({
  get pushSubscription() {
    mockTable.reached += 1;
    throw new Error("the push table must not be touched");
  },
}));
jest.mock("../config/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock("web-push", () => {
  throw new Error("Cannot find module 'web-push'");
});

const crypto = require("crypto");
const logger = require("../config/logger");
const push = require("../Services/PushService");

const ENV_NAMES = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT", "SCHOOL_PORTAL_URL"];
const savedEnv = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));

const setEnv = (values) => {
  for (const name of ENV_NAMES) delete process.env[name];
  Object.assign(process.env, values);
};

// Fresh throwaway keys: nothing real is used here.
const jwk = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
const PUBLIC_KEY = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64url");
const PRIVATE_KEY = jwk.d;
const goodSettings = { VAPID_PUBLIC_KEY: PUBLIC_KEY, VAPID_PRIVATE_KEY: PRIVATE_KEY, VAPID_SUBJECT: "mailto:ops@qalox.test" };

const sendEverything = () =>
  Promise.all([
    push.notifyUser("student", 5, { title: "T", body: "B" }),
    push.notifyUsers("teacher", [1, 2, 3], { title: "T" }, { collapseSeconds: 300, urgency: "high" }),
    push.notifyParentAlerts([{ parentId: 1, type: "absence", message: "m" }]),
    push.sendTest("admin", 1),
  ]);

beforeEach(() => {
  jest.clearAllMocks();
  push._reset();
  mockTable.reached = 0;
  setEnv({});
});

afterAll(() => {
  setEnv({});
  for (const [name, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[name] = value;
});

describe("pop-ups with no settings at all", () => {
  it("loads, and everything that sends answers 0 without touching the table", async () => {
    await expect(sendEverything()).resolves.toEqual([0, 0, 0, 0]);
    expect(mockTable.reached).toBe(0);
  });

  it("is off, and getConfig hands out nothing", () => {
    expect(push.getConfig()).toEqual({ enabled: false, publicKey: null, privateKey: null, subject: null });
  });

  it("says so once, at boot, naming the settings that are missing", () => {
    push.logStatus();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/OFF.*VAPID_PUBLIC_KEY.*VAPID_PRIVATE_KEY.*VAPID_SUBJECT/);
  });
});

describe("pop-ups with good settings, but the web-push package missing", () => {
  beforeEach(() => setEnv(goodSettings));

  it("count as off, so the settings endpoint never promises pop-ups that cannot arrive", () => {
    expect(push.getConfig()).toEqual({ enabled: false, publicKey: null, privateKey: null, subject: null });
  });

  it("send nothing and never touch the table", async () => {
    await expect(sendEverything()).resolves.toEqual([0, 0, 0, 0]);
    expect(mockTable.reached).toBe(0);
  });

  it("say at boot what to do, without printing a key", () => {
    push.logStatus();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const line = logger.warn.mock.calls[0][0];
    expect(line).toMatch(/OFF.*web-push.*npm install/);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(PRIVATE_KEY);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(PUBLIC_KEY);
  });
});

describe("the boot line", () => {
  it("never throws, even when the logger is missing a level", () => {
    const original = logger.warn;
    logger.warn = undefined;
    try {
      expect(() => push.logStatus()).not.toThrow();
    } finally {
      logger.warn = original;
    }
  });
});
