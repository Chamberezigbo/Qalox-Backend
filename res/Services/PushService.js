const crypto = require("crypto");
const prisma = require("../util/prisma");
const logger = require("../config/logger");

/**
 * Pop-up alerts ("Web Push"). A person who switched them on gets a pop-up on that phone or computer
 * for a new chat message or a new bell notification, even while Qalox is closed.
 *
 * A person is (recipientType, recipientId): admin = Admin.id, teacher = Staff.id, student = Student.id,
 * parent = Parent.id. One person can switch it on for several devices (max 10); a device belongs to
 * ONE person at a time (the endpoint is unique, so subscribing again from another account takes it).
 *
 * Everything that SENDS is safe to call from anywhere: it never throws and never rejects, and it does
 * nothing at all (not even a database query) until the three VAPID settings are valid. Callers do not
 * await it, and call it only once their own database change is committed. Nothing here may ever break
 * the request that triggered a pop-up.
 *
 * Settings (read every time they are needed, never at load, so a missing or bad one can only switch
 * pop-ups off, never stop the server): VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (both URL-safe base64) and
 * VAPID_SUBJECT (an https: or mailto: address; SCHOOL_PORTAL_URL is used when it starts with https://).
 *
 * Logging: the logger does not hide a subscription's endpoint, p256dh or auth, so none of them (and
 * never the private key) is ever passed to it. A failed send logs the status code and the push
 * service's host, nothing else.
 */

const RECIPIENT_TYPES = ["admin", "teacher", "student", "parent"];
const MAX_DEVICES_PER_PERSON = 10;

// The push services the browsers themselves use. An endpoint is a URL THIS SERVER will POST to, so a
// logged-in user must not be able to point it at anything else (an internal address, another site).
const ALLOWED_PUSH_HOSTS = ["fcm.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com"];

const MAX_ENDPOINT = 2048;
const MAX_TITLE = 80;
const MAX_BODY = 140;
const MAX_URL = 255;
const MAX_TAG = 64;
const MAX_USER_AGENT = 255;

const TTL_SECONDS = 24 * 60 * 60; // a device that is off for less than a day still gets it when it is back
const SEND_TIMEOUT_MS = 10 * 1000;
const SEND_CONCURRENCY = 8;
const LOOKUP_CHUNK = 500;
const COLLAPSE_MAX_ENTRIES = 5000;
const KEY_ERROR_LOG_INTERVAL_MS = 60 * 60 * 1000;

const URGENCIES = new Set(["very-low", "low", "normal", "high"]);
const BASE64URL = /^[A-Za-z0-9_-]+$/;

// Where a pop-up opens when the notification it belongs to has no page of its own.
const ROLE_HOME = {
  admin: "/admin/dashboard",
  teacher: "/staff/dashboard",
  student: "/student/dashboard",
  parent: "/parent/dashboard",
};

// A parent alert has no title of its own: the kind of alert gives it one.
const PARENT_ALERT_TITLES = new Map([
  ["absence", "Absence alert"],
  ["low_grade", "Low grade alert"],
  ["fee_reminder", "School fee reminder"],
  ["result_published", "Results published"],
  ["payment", "Payment received"],
]);

// Pop-ups of one kind that reach the same parent within this long are shown as one.
const PARENT_ALERT_FOLD_SECONDS = 5 * 60;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Logging can never be allowed to break what called it (a test may mock only some levels). */
function safeLog(level, message, meta) {
  try {
    if (meta) logger[level](message, meta);
    else logger[level](message);
  } catch (err) {
    /* ignore */
  }
}

const positiveInt = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const hashEndpoint = (endpoint) => crypto.createHash("sha256").update(String(endpoint), "utf8").digest("hex");

function hostOf(endpoint) {
  try {
    return new URL(endpoint).hostname;
  } catch (err) {
    return "unknown";
  }
}

function chunked(list, size) {
  const chunks = [];
  for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
  return chunks;
}

/** Runs worker(item) for every item, at most `limit` at a time. The worker must not throw. */
async function runPool(items, limit, worker) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await worker(item);
    }
  });
  await Promise.all(lanes);
}

const roleHomeUrl = (recipientType) => ROLE_HOME[recipientType] || "/";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const clean = (value) => (typeof value === "string" ? value.trim() : "");
const decode = (value) => (typeof value === "string" && BASE64URL.test(value) ? Buffer.from(value, "base64url") : null);

function isPublicKey(value) {
  const bytes = decode(value);
  return Boolean(bytes) && bytes.length === 65 && bytes[0] === 0x04;
}

function isPrivateKey(value) {
  const bytes = decode(value);
  return Boolean(bytes) && bytes.length === 32;
}

function isSubject(value) {
  if (typeof value !== "string") return false;
  if (/^mailto:/i.test(value)) return /^mailto:\s*[^\s@]+@[^\s@]+$/i.test(value);
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.length > 0;
  } catch (err) {
    return false;
  }
}

let envCache = null; // the last settings we read, so a call costs one string compare

/** What the environment says, and (for the boot log) what is wrong with it. Values never leave here. */
function inspectEnv() {
  const env = process.env;
  const raw = [env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY, env.VAPID_SUBJECT, env.SCHOOL_PORTAL_URL].join("\u0001");
  if (envCache && envCache.raw === raw) return envCache.result;

  const publicKey = clean(env.VAPID_PUBLIC_KEY);
  const privateKey = clean(env.VAPID_PRIVATE_KEY);
  const explicitSubject = clean(env.VAPID_SUBJECT);
  const portalUrl = clean(env.SCHOOL_PORTAL_URL);
  const problems = [];

  if (!publicKey) problems.push("VAPID_PUBLIC_KEY is not set");
  else if (!isPublicKey(publicKey)) problems.push("VAPID_PUBLIC_KEY is not a valid key (65 bytes, URL-safe base64 without padding)");

  if (!privateKey) problems.push("VAPID_PRIVATE_KEY is not set");
  else if (!isPrivateKey(privateKey)) problems.push("VAPID_PRIVATE_KEY is not a valid key (32 bytes, URL-safe base64 without padding)");

  // Each key can look fine on its own and still not belong together (a public key from one run with a
  // private key from another, the easiest mistake to make). The push services then refuse every pop-up,
  // while the portal would keep offering them, so a mixed-up pair counts as not set up.
  if (isPublicKey(publicKey) && isPrivateKey(privateKey) && !keysMatch(publicKey, privateKey)) {
    problems.push("VAPID_PRIVATE_KEY does not belong to VAPID_PUBLIC_KEY (both must come from the same generated pair)");
  }

  let subject = null;
  if (explicitSubject) {
    if (isSubject(explicitSubject)) subject = explicitSubject;
    else problems.push("VAPID_SUBJECT is not valid (use an https: address or a mailto: email address)");
  } else if (/^https:\/\//i.test(portalUrl) && isSubject(portalUrl)) {
    subject = portalUrl;
  } else {
    problems.push("VAPID_SUBJECT is not set (and SCHOOL_PORTAL_URL is not an https:// address to fall back to)");
  }

  const valid = problems.length === 0;
  const result = valid ? { valid, publicKey, privateKey, subject, problems } : { valid, publicKey: null, privateKey: null, subject: null, problems };
  envCache = { raw, result };
  return result;
}

// web-push is loaded the first time it is needed, so a server where it was not installed still boots.
let webPush; // undefined = not tried yet, null = not available

function loadWebPush() {
  if (webPush !== undefined) return webPush;
  try {
    webPush = require("web-push") || null;
  } catch (err) {
    webPush = null;
  }
  return webPush;
}

/**
 * The settings, ready to use: { enabled, publicKey, privateKey, subject }. Pop-ups are enabled only when
 * all three VAPID settings are valid (and web-push is installed); otherwise the three values are null.
 */
function getConfig() {
  const env = inspectEnv();
  if (env.valid && loadWebPush()) {
    return { enabled: true, publicKey: env.publicKey, privateKey: env.privateKey, subject: env.subject };
  }
  return { enabled: false, publicKey: null, privateKey: null, subject: null };
}

/** Does this private key belong to this public key? A pair mixed up from two runs never works. */
function keysMatch(publicKey, privateKey) {
  try {
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(privateKey, "base64url"));
    return ecdh.getPublicKey().equals(Buffer.from(publicKey, "base64url"));
  } catch (err) {
    return false;
  }
}

/** One line at boot: pop-ups are on, or exactly which setting stops them. Never prints a value. */
function logStatus() {
  const env = inspectEnv();
  if (env.valid && loadWebPush()) {
    safeLog("info", "[PUSH] Pop-up notifications are ON (VAPID keys loaded).");
    return;
  }
  const problems = env.valid ? ["the web-push package is not installed (run npm install)"] : env.problems;
  safeLog("warn", `[PUSH] Pop-up notifications are OFF: ${problems.join("; ")}. See docs/SETUP.md.`);
}

let configuredFor = null; // the settings web-push was last given
let rejectedFor = null; // settings web-push refused, so we do not try (and log) again every call

/** web-push, told our VAPID details (only when they changed), or null when it cannot be used. */
function readyWebPush(config) {
  const lib = loadWebPush();
  if (!lib) return null;
  const signature = `${config.subject}\u0001${config.publicKey}\u0001${config.privateKey}`;
  if (signature === rejectedFor) return null;
  if (signature !== configuredFor) {
    try {
      lib.setVapidDetails(config.subject, config.publicKey, config.privateKey);
    } catch (err) {
      rejectedFor = signature;
      safeLog("error", "[PUSH] The VAPID settings were refused by the web-push library, so pop-ups are not being sent. Check VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT.");
      return null;
    }
    configuredFor = signature;
  }
  return lib;
}

// ---------------------------------------------------------------------------
// Which endpoints we will talk to
// ---------------------------------------------------------------------------

// https, a plain host name, an optional :443, then a path of printable ASCII (no spaces, no backslash).
// web-push reads the endpoint with the older url.parse, and this check with the WHATWG URL parser: the two
// disagree about where the host ends for odd input (";", "%", a tab...). Allowing only the plain shape
// below means they cannot disagree, so the host checked is the host that is called.
const ENDPOINT_SHAPE = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::443)?(?:\/[\x21-\x5b\x5d-\x7e]*)?$/i;

function isAllowedEndpoint(endpoint) {
  if (typeof endpoint !== "string" || endpoint.length > MAX_ENDPOINT || !ENDPOINT_SHAPE.test(endpoint)) return false;
  let url;
  try {
    url = new URL(endpoint);
  } catch (err) {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  if (url.port !== "" && url.port !== "443") return false;
  const host = url.hostname.toLowerCase();
  return ALLOWED_PUSH_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

const cleanUserAgent = (value) => {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, MAX_USER_AGENT);
  return text || null;
};

/** Keeps a person's newest devices only; `keepHash` (the one just registered) is never dropped. */
async function keepNewestDevices(recipientType, recipientId, keepHash) {
  try {
    const older = await prisma.pushSubscription.findMany({
      where: { recipientType, recipientId },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      skip: MAX_DEVICES_PER_PERSON,
      select: { id: true, endpointHash: true },
    });
    const drop = older.filter((row) => row.endpointHash !== keepHash).map((row) => row.id);
    if (drop.length > 0) await prisma.pushSubscription.deleteMany({ where: { id: { in: drop } } });
  } catch (err) {
    // The device is registered; a failed clean-up only means an old one stays until the next time.
    safeLog("warn", "[PUSH] Could not remove a person's oldest devices", { error: err && err.name });
  }
}

/**
 * Registers (or re-registers) one device for one person. The endpoint is unique: if the device was
 * registered for someone else, it now belongs to this person.
 * @param {{ recipientType: string, recipientId: number, schoolId?: number|null, subscription: { endpoint: string, keys: { p256dh: string, auth: string } }, userAgent?: string }} input
 */
async function subscribe({ recipientType, recipientId, schoolId, subscription, userAgent }) {
  const endpoint = subscription && subscription.endpoint;
  const p256dh = subscription && subscription.keys && subscription.keys.p256dh;
  const auth = subscription && subscription.keys && subscription.keys.auth;
  const keysOk = [p256dh, auth].every((key) => typeof key === "string" && key.length > 0 && key.length <= 255);
  if (!RECIPIENT_TYPES.includes(recipientType) || !positiveInt(recipientId) || !isAllowedEndpoint(endpoint) || !keysOk) {
    // Required here, not at the top: this file must load (and the sending functions work) even where
    // the TypeScript sources are not compiled.
    const { AppError } = require("../util/AppError");
    throw new AppError("That push subscription is not valid", 400);
  }

  const endpointHash = hashEndpoint(endpoint);
  const data = {
    recipientType,
    recipientId: Number(recipientId),
    schoolId: positiveInt(schoolId),
    endpoint,
    p256dh,
    auth,
    userAgent: cleanUserAgent(userAgent),
  };

  try {
    await prisma.pushSubscription.upsert({ where: { endpointHash }, create: { endpointHash, ...data }, update: data });
  } catch (err) {
    if (!err || err.code !== "P2002") throw err;
    // Two requests registered this device at the same moment and the other one got there first.
    await prisma.pushSubscription.update({ where: { endpointHash }, data });
  }

  await keepNewestDevices(data.recipientType, data.recipientId, endpointHash);
}

/** Removes a device, but only when this person owns it. Returns whether something was removed. */
async function unsubscribe({ recipientType, recipientId, endpoint }) {
  // Prisma drops a filter whose value is undefined, which here would remove the device whoever owns it.
  const ownerId = positiveInt(recipientId);
  if (!RECIPIENT_TYPES.includes(recipientType) || !ownerId) return false;
  if (typeof endpoint !== "string" || endpoint.length === 0) return false;
  const { count } = await prisma.pushSubscription.deleteMany({
    where: { endpointHash: hashEndpoint(endpoint), recipientType, recipientId: ownerId },
  });
  return count > 0;
}

// ---------------------------------------------------------------------------
// The message
// ---------------------------------------------------------------------------

// Line breaks and other control characters become a space; characters that flip the text direction go.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const BIDI_CHARS = /[\u202a-\u202e\u2066-\u2069]/g;
// A cut must not leave half of an emoji (a lone first half of a surrogate pair) at the end.
const endsInHighSurrogate = (text) => {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff;
};

function cleanText(value, max) {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  const flat = text.replace(BIDI_CHARS, "").replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  let cut = flat.slice(0, max - 1);
  if (endsInHighSurrogate(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}\u2026`;
}

function cleanTag(value) {
  if (typeof value !== "string") return undefined;
  const tag = value.replace(/[\u0000-\u0020\u007f-\u009f]/g, "").slice(0, MAX_TAG);
  return tag || undefined;
}

// A path inside the portal: ONE leading slash ("//host" and "/\host" would leave the portal), no spaces.
function cleanUrl(value, recipientType) {
  if (typeof value === "string") {
    const url = value.trim();
    if (url.length > 0 && url.length <= MAX_URL && url[0] === "/" && url[1] !== "/" && !/[\u0000-\u0020\u007f-\u009f\\]/.test(url)) {
      return url;
    }
  }
  return roleHomeUrl(recipientType);
}

/**
 * The exact message the phone receives: { title (<=80), body (<=140, one line), url (a path in the portal),
 * tag? (<=64), renotify? }. Whatever the caller passed is trimmed, flattened and cut to fit.
 */
function sanitisePayload(recipientType, payload) {
  const input = payload && typeof payload === "object" ? payload : {};
  const message = {
    title: cleanText(input.title, MAX_TITLE) || "Qalox",
    body: cleanText(input.body, MAX_BODY),
    url: cleanUrl(input.url, recipientType),
  };
  const tag = cleanTag(input.tag);
  if (tag) {
    message.tag = tag;
    // The browser refuses renotify without a tag.
    if (input.renotify === true) message.renotify = true;
  }
  return message;
}

// What a pop-up may say. Anybody holding a locked phone can read a pop-up, so by default it only says
// what KIND of thing happened ("Absence alert", "New message") and sends the person into Qalox for the
// rest: no child's name, no amount, nothing anybody typed. A school that would rather have the full
// text on the lock screen sets PUSH_SHOW_DETAILS=true. (A notice from the school is the exception: it
// is written for everybody it goes to, so it is shown as written.)
const PRIVATE_BODY = "Open Qalox to see the details.";
const PRIVATE_CHAT_BODY = "Open Qalox to read it.";

const showDetails = () => clean(process.env.PUSH_SHOW_DETAILS).toLowerCase() === "true";

/** The text for a pop-up's body: `text` itself when details are switched on, otherwise a neutral line. */
const privateBody = (text) => (showDetails() ? text : PRIVATE_BODY);

/** The pop-up for a chat message: who it is from and what it says (or just that there is one) and the conversation to open. */
function chatPayload({ recipientType, conversationId, senderName, text, attachmentName }) {
  const home = recipientType === "teacher" ? "/staff/messages" : "/student/messages";
  const detailed = showDetails();
  return {
    title: (detailed && senderName) || "New message",
    body: detailed ? text || attachmentName || "Sent you a message" : PRIVATE_CHAT_BODY,
    url: `${home}?c=${conversationId}`,
    tag: `chat-${conversationId}`,
    renotify: true,
  };
}

/**
 * The pop-up for a parent alert (absence, low grade, fee reminder, published results, payment): the kind
 * of alert as its title and, when details are on, the alert's own message. Alerts come in bursts (a
 * whole class's results, a fee for two children) and, with the text private, would look identical, so
 * they carry a tag per kind and a parent sees one pop-up of each kind (see notifyParentAlerts).
 */
function parentAlertPayload(type, message) {
  const detailed = showDetails();
  const payload = { title: PARENT_ALERT_TITLES.get(type) || "Qalox", body: privateBody(message), url: roleHomeUrl("parent") };
  if (type === "result_published" || !detailed) payload.tag = `parent-${String(type || "alert")}`;
  return payload;
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

// "Do not send this person another pop-up with this tag for a while" (a student gets one results row
// per subject within seconds). Kept in memory: a restart only means one extra pop-up.
const collapseUntil = new Map(); // "student:7:results-published" -> time it may send again

function pruneCollapse(now) {
  if (collapseUntil.size <= COLLAPSE_MAX_ENTRIES) return;
  for (const [key, until] of collapseUntil) {
    if (until <= now) collapseUntil.delete(key);
  }
  // Everything left is still in force: drop the oldest, so memory stays bounded.
  for (const key of collapseUntil.keys()) {
    if (collapseUntil.size <= COLLAPSE_MAX_ENTRIES) break;
    collapseUntil.delete(key);
  }
}

/** Takes the window for every target not already inside one; returns who may be sent to and what was taken. */
function reserveCollapse(recipientType, targets, windowMs) {
  const now = Date.now();
  pruneCollapse(now);
  const allowed = [];
  const taken = [];
  for (const target of targets) {
    if (!target.tag) {
      allowed.push(target);
      continue;
    }
    const key = `${recipientType}:${target.id}:${target.tag}`;
    const until = collapseUntil.get(key);
    if (until !== undefined && until > now) continue;
    const mine = now + windowMs;
    collapseUntil.set(key, mine);
    taken.push({ key, until: mine, id: target.id });
    allowed.push(target);
  }
  return { allowed, taken };
}

/** Gives a window back (nobody was sent anything), unless a newer one has replaced it since. */
function releaseCollapse(taken, shouldRelease) {
  for (const entry of taken) {
    if (shouldRelease(entry) && collapseUntil.get(entry.key) === entry.until) collapseUntil.delete(entry.key);
  }
}

let lastKeyErrorAt = 0;

/** The push service refused our VAPID credentials: say so once an hour, not once per person. */
function logKeysRejected(status, host) {
  const now = Date.now();
  if (lastKeyErrorAt && now - lastKeyErrorAt < KEY_ERROR_LOG_INTERVAL_MS) return;
  lastKeyErrorAt = now;
  safeLog(
    "error",
    "[PUSH] A push service refused our VAPID keys, so pop-ups are not arriving. Check VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT, and that devices subscribed with the current public key (see docs/SETUP.md).",
    { status, host },
  );
}

async function dropDevice(id) {
  try {
    await prisma.pushSubscription.deleteMany({ where: { id } });
  } catch (err) {
    safeLog("warn", "[PUSH] Could not remove a device the push service says is gone", { error: err && err.name });
  }
}

/** Sends one message to one device. Never throws; true only when the push service accepted it. */
async function sendToDevice(lib, job, pushOptions) {
  const { row, json } = job;
  try {
    await lib.sendNotification({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, json, pushOptions);
    return true;
  } catch (err) {
    const status = Number(err && err.statusCode) || 0;
    const host = hostOf(row.endpoint);
    if (status === 404 || status === 410) {
      // The browser has forgotten this device (app removed, permission revoked): stop trying.
      await dropDevice(row.id);
    } else if (status === 401 || status === 403) {
      logKeysRejected(status, host);
    } else {
      safeLog("warn", "[PUSH] A pop-up could not be sent", {
        host,
        ...(status ? { status } : {}),
        ...(err && typeof err.code === "string" ? { code: err.code } : {}),
        ...(!status && err && typeof err.name === "string" ? { error: err.name } : {}),
      });
    }
    return false;
  }
}

/** Every device of the given people, in one query per 500 people. */
async function findDevices(recipientType, ids) {
  const rows = [];
  for (const chunk of chunked(ids, LOOKUP_CHUNK)) {
    const found = await prisma.pushSubscription.findMany({
      where: { recipientType, recipientId: { in: chunk } },
      select: { id: true, recipientId: true, endpoint: true, p256dh: true, auth: true },
    });
    rows.push(...found);
  }
  return rows;
}

/**
 * Sends targets = [{ id, json, tag? }] (a person and the exact message for them) to every device of
 * each. Resolves to the number of devices that accepted a message.
 */
async function deliver(recipientType, targets, options) {
  if (!RECIPIENT_TYPES.includes(recipientType) || targets.length === 0) return 0;
  const config = getConfig();
  if (!config.enabled) return 0;
  const lib = readyWebPush(config);
  if (!lib) return 0;

  const settings = options && typeof options === "object" ? options : {};
  const urgency = URGENCIES.has(settings.urgency) ? settings.urgency : "normal";
  const seconds = Number(settings.collapseSeconds);
  const windowMs = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;

  let wanted = targets;
  let taken = [];
  if (windowMs > 0) {
    ({ allowed: wanted, taken } = reserveCollapse(recipientType, targets, windowMs));
    if (wanted.length === 0) return 0;
  }

  let rows;
  try {
    rows = await findDevices(recipientType, [...new Set(wanted.map((target) => target.id))]);
  } catch (err) {
    releaseCollapse(taken, () => true);
    throw err;
  }
  // Someone with no device was not sent anything, so the window must not count for them.
  const withDevice = new Set(rows.map((row) => Number(row.recipientId)));
  releaseCollapse(taken, (entry) => !withDevice.has(entry.id));

  const devicesOf = new Map();
  for (const row of rows) {
    const id = Number(row.recipientId);
    if (!devicesOf.has(id)) devicesOf.set(id, []);
    devicesOf.get(id).push(row);
  }
  const jobs = [];
  for (const target of wanted) {
    for (const row of devicesOf.get(target.id) || []) jobs.push({ row, json: target.json });
  }

  const pushOptions = { TTL: TTL_SECONDS, urgency, timeout: SEND_TIMEOUT_MS };
  let sent = 0;
  await runPool(jobs, SEND_CONCURRENCY, async (job) => {
    if (await sendToDevice(lib, job, pushOptions)) sent += 1;
  });
  return sent;
}

/**
 * Runs `build()` (which returns the delivery promise) without ever throwing or rejecting. Not set up
 * means 0, before anything else is touched.
 */
function safely(build) {
  try {
    if (!getConfig().enabled) return Promise.resolve(0);
    return Promise.resolve(build()).then(
      (sent) => (Number.isInteger(sent) ? sent : 0),
      (err) => {
        safeLog("warn", "[PUSH] Pop-ups could not be delivered", { error: err && err.name });
        return 0;
      },
    );
  } catch (err) {
    safeLog("warn", "[PUSH] Pop-ups could not be delivered", { error: err && err.name });
    return Promise.resolve(0);
  }
}

function toIdList(ids) {
  const list = Array.isArray(ids) ? ids : ids instanceof Set ? [...ids] : ids == null ? [] : [ids];
  return [...new Set(list.map(positiveInt).filter(Boolean))];
}

/**
 * A pop-up for each of these people. Resolves to how many devices received it; never rejects.
 * @param {"admin"|"teacher"|"student"|"parent"} recipientType
 * @param {number[]} ids
 * @param {{ title: string, body?: string, url?: string, tag?: string, renotify?: boolean }} payload
 * @param {{ urgency?: "very-low"|"low"|"normal"|"high", collapseSeconds?: number }} [options]
 *   collapseSeconds: skip a person who already got a pop-up with the same tag within this many seconds.
 */
function notifyUsers(recipientType, ids, payload, options) {
  return safely(() => {
    const message = sanitisePayload(recipientType, payload);
    const json = JSON.stringify(message);
    const targets = toIdList(ids).map((id) => ({ id, json, tag: message.tag }));
    return deliver(recipientType, targets, options);
  });
}

/** A pop-up for one person. See notifyUsers. */
function notifyUser(recipientType, id, payload, options) {
  return notifyUsers(recipientType, [id], payload, options);
}

/**
 * Pop-ups for parent alerts. Each alert has its own message, so this takes [{ parentId, type, message }]
 * and still looks the devices up in one go. Alerts of one kind for the same parent within five minutes
 * (two children absent, a class's results) show as one pop-up: the alerts themselves are all saved.
 * Resolves to the number of devices reached; never rejects.
 */
function notifyParentAlerts(alerts) {
  return safely(() => {
    const targets = [];
    for (const alert of Array.isArray(alerts) ? alerts : []) {
      const id = positiveInt(alert && alert.parentId);
      if (!id) continue;
      const message = sanitisePayload("parent", parentAlertPayload(alert.type, alert.message));
      targets.push({ id, json: JSON.stringify(message), tag: message.tag });
    }
    return deliver("parent", targets, { urgency: "normal", collapseSeconds: PARENT_ALERT_FOLD_SECONDS });
  });
}

/** A test pop-up to this person's own devices. Resolves to how many received it. */
function sendTest(recipientType, recipientId) {
  return notifyUser(
    recipientType,
    recipientId,
    {
      title: "Qalox pop-ups are on",
      body: "This is a test. You will get a pop-up like this for new messages and notifications.",
      url: roleHomeUrl(recipientType),
      tag: "qalox-test",
      renotify: true,
    },
    { urgency: "high" },
  );
}

/** For tests: forget everything remembered in memory. */
function _reset() {
  envCache = null;
  webPush = undefined;
  configuredFor = null;
  rejectedFor = null;
  lastKeyErrorAt = 0;
  collapseUntil.clear();
}

/** For tests: how many "already sent" windows are being remembered. */
const _collapseSize = () => collapseUntil.size;

module.exports = {
  RECIPIENT_TYPES,
  MAX_DEVICES_PER_PERSON,
  ALLOWED_PUSH_HOSTS,
  getConfig,
  logStatus,
  isAllowedEndpoint,
  hashEndpoint,
  subscribe,
  unsubscribe,
  sendTest,
  notifyUser,
  notifyUsers,
  notifyParentAlerts,
  sanitisePayload,
  roleHomeUrl,
  showDetails,
  privateBody,
  parentAlertPayload,
  chatPayload,
  _reset,
  _collapseSize,
};
