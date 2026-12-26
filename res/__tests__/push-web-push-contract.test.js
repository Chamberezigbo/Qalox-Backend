// PushService against the REAL web-push library, with only the network cut off (https.request is faked).
// The unit tests fake the library, so they cannot tell whether the keys, the subject and the options
// PushService hands over are ones the library accepts, or whether the errors it raises are the ones
// PushService understands. This file can. Keys are made fresh here; nothing is sent anywhere.
jest.mock("../util/prisma", () => ({
  pushSubscription: { findMany: jest.fn(), upsert: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
}));
jest.mock("../config/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const crypto = require("crypto");
const https = require("https");
const url = require("url");
const { EventEmitter } = require("events");
const prisma = require("../util/prisma");
const logger = require("../config/logger");
const push = require("../Services/PushService");

const ENV_NAMES = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT", "SCHOOL_PORTAL_URL"];
const savedEnv = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));

const jwk = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
const PUBLIC_KEY = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64url");
const PRIVATE_KEY = jwk.d;
const SUBJECT = "mailto:ops@qalox.test";

const setEnv = (values) => {
  for (const name of ENV_NAMES) delete process.env[name];
  Object.assign(process.env, values);
};
const enable = (over = {}) => setEnv({ VAPID_PUBLIC_KEY: PUBLIC_KEY, VAPID_PRIVATE_KEY: PRIVATE_KEY, VAPID_SUBJECT: SUBJECT, ...over });

/** What a browser really gives: a P-256 public key (65 bytes) and a 16-byte secret, both URL-safe base64. */
const browserKeys = () => {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") };
};

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc:APA91b-def_ghi";
const device = (endpoint = ENDPOINT, id = 1, recipientId = 5) => ({ id, recipientId, endpoint, ...browserKeys() });

const requests = [];
/** Replaces the network. `respond(options)` returns a status code, or an Error to fail the connection. */
function fakeNetwork(respond) {
  requests.length = 0;
  jest.spyOn(https, "request").mockImplementation((options, onResponse) => {
    const req = new EventEmitter();
    const chunks = [];
    req.write = (chunk) => chunks.push(Buffer.from(chunk));
    req.destroy = (err) => process.nextTick(() => req.emit("error", err));
    req.end = () => {
      requests.push({ options, body: Buffer.concat(chunks), req });
      process.nextTick(() => {
        const outcome = respond(options, req);
        if (outcome === "silence") return;
        if (outcome instanceof Error) {
          req.emit("error", outcome);
          return;
        }
        const res = new EventEmitter();
        res.statusCode = outcome;
        res.headers = {};
        onResponse(res);
        res.emit("data", "");
        res.emit("end");
      });
    };
    return req;
  });
}

const vapid = (header) => {
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header || "");
  return match && { claims: JSON.parse(Buffer.from(match[2], "base64url").toString("utf8")), key: match[4] };
};

const everythingLogged = () => JSON.stringify(["info", "warn", "error"].flatMap((level) => logger[level].mock.calls));

beforeEach(() => {
  jest.resetAllMocks();
  jest.restoreAllMocks();
  push._reset();
  enable();
  prisma.pushSubscription.findMany.mockResolvedValue([device()]);
  prisma.pushSubscription.deleteMany.mockResolvedValue({ count: 1 });
  fakeNetwork(() => 201);
});

afterAll(() => {
  setEnv({});
  for (const [name, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[name] = value;
});

describe("a pop-up through the real library", () => {
  it("is one encrypted POST to the push service, signed with our VAPID keys, with our TTL, urgency and timeout", async () => {
    const sent = await push.notifyUser("student", 5, { title: "Hello there", body: "A secret body", url: "/student/dashboard" }, { urgency: "high" });

    expect(sent).toBe(1);
    expect(requests).toHaveLength(1);
    const { options, body } = requests[0];
    expect(options).toMatchObject({ hostname: "fcm.googleapis.com", path: "/fcm/send/abc:APA91b-def_ghi", method: "POST", timeout: 10000 });
    expect(options.headers).toMatchObject({ TTL: 86400, Urgency: "high", "Content-Encoding": "aes128gcm" });

    const signed = vapid(options.headers.Authorization);
    expect(signed).not.toBeNull();
    expect(signed.key).toBe(PUBLIC_KEY);
    expect(signed.claims).toMatchObject({ aud: "https://fcm.googleapis.com", sub: SUBJECT });
    expect(signed.claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));

    expect(body.length).toBeGreaterThan(0);
    expect(body.toString("latin1")).not.toContain("A secret body");
  });

  it.each(["very-low", "low", "normal", "high"])("accepts the urgency %s", async (urgency) => {
    await expect(push.notifyUser("student", 5, { title: "T" }, { urgency })).resolves.toBe(1);
    expect(requests[0].options.headers.Urgency).toBe(urgency);
  });

  it("is accepted with each kind of subject, and signs with the one given", async () => {
    const subjects = [
      { VAPID_SUBJECT: "https://app.qalox.test" },
      { VAPID_SUBJECT: "mailto:ops@qalox.test" },
      { VAPID_SUBJECT: "mailto: ops@qalox.test" },
      { SCHOOL_PORTAL_URL: "https://school.qalox.test" }, // no VAPID_SUBJECT: the portal address is used
    ];
    for (const subjectEnv of subjects) {
      setEnv({ VAPID_PUBLIC_KEY: PUBLIC_KEY, VAPID_PRIVATE_KEY: PRIVATE_KEY, ...subjectEnv });
      fakeNetwork(() => 201);

      await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(1);

      expect(vapid(requests[0].options.headers.Authorization).claims.sub).toBe(subjectEnv.VAPID_SUBJECT || subjectEnv.SCHOOL_PORTAL_URL);
    }
  });

  it("goes to each push service the browsers use, at the host and path that were checked", async () => {
    const endpoints = [
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAAAB",
      "https://web.push.apple.com/QOq-abc_def",
      "https://wns2-par02p.notify.windows.com/w/?token=BQYA%2Fabc%3D",
      "https://fcm.googleapis.com:443/fcm/send/abc",
    ];
    for (const endpoint of endpoints) {
      prisma.pushSubscription.findMany.mockResolvedValue([device(endpoint)]);
      fakeNetwork(() => 201);
      await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(1);
      expect(requests[0].options.hostname).toBe(new URL(endpoint).hostname);
      expect(requests[0].options.path).toBe(new URL(endpoint).pathname + new URL(endpoint).search);
    }
  });

  it("keeps working after the keys are changed: the library is given the new ones", async () => {
    await push.notifyUser("student", 5, { title: "T" });
    const other = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
    const otherPublic = Buffer.concat([Buffer.from([4]), Buffer.from(other.x, "base64url"), Buffer.from(other.y, "base64url")]).toString("base64url");
    enable({ VAPID_PUBLIC_KEY: otherPublic, VAPID_PRIVATE_KEY: other.d });
    fakeNetwork(() => 201);

    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(1);
    expect(vapid(requests[0].options.headers.Authorization).key).toBe(otherPublic);
  });
});

describe("the real library's errors, as PushService reads them", () => {
  it.each([404, 410])("a %i makes it forget the device", async (status) => {
    fakeNetwork(() => status);
    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(0);
    expect(prisma.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: 1 } });
  });

  it.each([401, 403])("a %i keeps the device and logs one error about the keys", async (status) => {
    fakeNetwork(() => status);
    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(0);
    expect(prisma.pushSubscription.deleteMany).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][1]).toEqual({ status, host: "fcm.googleapis.com" });
  });

  it("a 500 is a warning with the status and the host only", async () => {
    fakeNetwork(() => 500);
    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(0);
    expect(prisma.pushSubscription.deleteMany).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][1]).toEqual({ host: "fcm.googleapis.com", status: 500 });
  });

  it("a dropped connection is a warning with the error code and the host only", async () => {
    fakeNetwork(() => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(0);
    expect(logger.warn.mock.calls[0][1]).toMatchObject({ host: "fcm.googleapis.com", code: "ECONNRESET" });
  });

  it("a push service that never answers is cut off at the timeout, as a warning", async () => {
    fakeNetwork((_options, req) => {
      process.nextTick(() => req.emit("timeout"));
      return "silence";
    });
    await expect(push.notifyUser("student", 5, { title: "T" })).resolves.toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("never writes a subscription, an endpoint path or a key to the log, whatever happens", async () => {
    const row = device();
    prisma.pushSubscription.findMany.mockResolvedValue([row]);
    for (const status of [201, 403, 410, 500]) {
      fakeNetwork(() => status);
      await push.notifyUser("student", 5, { title: "T" });
    }
    const logged = everythingLogged();
    for (const secret of [row.p256dh, row.auth, "/fcm/send/abc", PRIVATE_KEY, PUBLIC_KEY]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe("the host that is checked is the host that is called", () => {
  // web-push finds the host with url.parse; PushService checks it with the WHATWG URL parser. For odd input
  // the two disagree about where the host ends, so an endpoint is only accepted in a plain shape on which
  // they cannot disagree. This tries a lot of odd input and holds every accepted endpoint to that.
  it("never accepts an endpoint that the two parsers read differently", () => {
    const hosts = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com", "x.notify.windows.com"];
    const odd = ["", ";", "%", "%2f", "%40", "\\", "\t", "\n", " ", "@", "#", "?", ":", "[", "]", "{", "}", "|", "^", "`", "<", ">", '"', "'", "\u00e9", "\u2025", "\uff0e", "\u3002", "\u0000", "..", ".", "-", "_", "*", "!", "$", "&", "(", ")", "+", ",", "=", "~", "/", "//"];
    let accepted = 0;
    for (const host of hosts) {
      for (const bit of odd) {
        const candidates = [
          `https://${bit}${host}/x`,
          `https://${host}${bit}/x`,
          `https://${host.replace(".", `${bit}.`)}/x`,
          `https://${host}/${bit}x`,
          `https://a${bit}@${host}/x`,
          `https://${bit}.${host}/x`,
          `https://${host}:${bit}443/x`,
          `https://${host}${bit}:443/x`,
          `https://${host}:443${bit}`,
        ];
        for (const candidate of candidates) {
          if (!push.isAllowedEndpoint(candidate)) continue;
          accepted += 1;
          const parsed = url.parse(candidate);
          const standard = new URL(candidate);
          expect(parsed.hostname).toBe(standard.hostname);
          expect(parsed.protocol).toBe("https:");
          expect(parsed.port || "443").toBe(standard.port || "443");
          expect(parsed.auth).toBeNull();
        }
      }
    }
    expect(accepted).toBeGreaterThan(50);
  });
});
