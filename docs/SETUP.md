# 📚 Qalox API Documentation Setup Guide

## Quick Start

### Enable Documentation (3 Ways)

#### Option 1: Auto-Start with Docs (Recommended)

**macOS/Linux:**
```bash
chmod +x scripts/start-with-docs.sh
./scripts/start-with-docs.sh
```
✅ Automatically opens Swagger UI in browser after server starts

**Windows:**
```cmd
scripts/start-with-docs.bat
```
✅ Automatically opens Swagger UI in browser after server starts

---

#### Option 2: Manual Start with Env Variable

```bash
# Set environment variable
ENABLE_DOCS=true npm run dev

# Or on Windows:
set ENABLE_DOCS=true && npm run dev
```

Then open browser to: **http://localhost:3000/docs**

---

#### Option 3: Update .env File

Edit `.env` file:
```env
ENABLE_DOCS="true"
```

Then start normally:
```bash
npm run dev
```

Then open browser to: **http://localhost:3000/docs**

---

## 🎯 Accessing Documentation

Once docs are enabled and server is running, you have **three separate API documentations**:

| Resource | URL | Description |
|----------|-----|-------------|
| **Marketer Portal API** | `http://localhost:3000/docs` | Marketer Portal endpoints (28 endpoints) |
| **School System API** | `http://localhost:3000/docs/school-system` | School management endpoints (100+ endpoints) |
| **Documentation Index** | `http://localhost:3000/api/docs` | JSON index of all documentation |
| **OpenAPI Specs** | `/api/docs/openapi.yaml` | Marketer Portal YAML spec |
| | `/api/docs/openapi-school-system.yaml` | School System YAML spec |
| **Reference Guide** | `http://localhost:3000/api/docs/reference` | Developer reference (Markdown) |

---

## ✨ Features

### Swagger UI at `/docs`
- 🎨 Beautiful interactive interface
- 📝 Try out endpoints directly in browser
- 🔍 Full request/response inspection
- 📊 Schema visualization
- 🔐 Authentication header support (x-service-key)

### Endpoints Documented
- ✅ All 28 endpoints
- ✅ Request/response examples
- ✅ Query parameters
- ✅ Error codes
- ✅ Authentication details

### Environment-Based
- 🔧 Enable with `ENABLE_DOCS=true`
- 🚫 Disable by default (security)
- 💾 No performance impact when disabled

---

## 🛠️ Architecture

### How It Works

```
Request to /docs
    ↓
Documentation Middleware
    ├─ Checks ENABLE_DOCS env variable
    ├─ Serves Swagger UI HTML
    └─ Provides /api/docs/openapi.yaml
        ↓
    Swagger UI loads OpenAPI spec
        ↓
    Interactive API explorer ready
```

### File Structure

```
Qalox/
├── scripts/
│   ├── start-with-docs.sh    (macOS/Linux starter)
│   └── start-with-docs.bat   (Windows starter)
├── docs/
│   ├── openapi.yaml          (OpenAPI specification)
│   ├── ENDPOINT_REFERENCE.md (Developer reference)
│   ├── README.md             (Documentation index)
│   └── SETUP.md              (This file)
├── res/middleware/
│   └── documentation.js       (Docs middleware)
├── .env                       (ENABLE_DOCS=true)
└── app.ts                     (Middleware integration)
```

---

## 📋 Configuration Options

### Enable Documentation
```env
ENABLE_DOCS="true"
```
- Enables Swagger UI at `/docs`
- Serves OpenAPI spec at `/api/docs/openapi.yaml`
- Logs when documentation is accessed

### Disable Documentation
```env
ENABLE_DOCS="false"
# OR omit the variable entirely
```
- No documentation endpoints registered
- No performance overhead
- Good for production if not needed

---

## 🚀 Usage Examples

### Try an Endpoint in Swagger UI

1. **Open:** http://localhost:3000/docs
2. **Find:** The endpoint you want to test (e.g., GET /commissions)
3. **Click:** "Try it out"
4. **Add Header:** Set `x-service-key` in headers
5. **Add Params:** Fill in query parameters (e.g., `marketerId=1`)
6. **Execute:** Click "Execute" button
7. **View:** Response appears below

### Import into Postman

1. Open Postman
2. Click "Import"
3. Enter URL: `http://localhost:3000/api/docs/openapi.yaml`
4. Collection auto-creates with all endpoints
5. Add `x-service-key` header to environment
6. Start testing

### Generate API Client

Use OpenAPI spec to generate client code:

```bash
# Generate TypeScript client
npx openapi-generator-cli generate \
  -i http://localhost:3000/api/docs/openapi.yaml \
  -g typescript-axios \
  -o ./generated-client
```

---

## 🔒 Security Notes

### Production Deployments

By default, `ENABLE_DOCS` is set to `true` in `.env` for development.

**For Production:**
```env
ENABLE_DOCS="false"
```

Or remove from .env entirely. This prevents exposing API details in production.

### Authentication Header

Swagger UI includes a default placeholder `x-service-key` header. Replace with actual service key when testing.

---

## 📝 Logging

When docs are enabled, all documentation access is logged:

```
[INFO] ✅ Documentation endpoint enabled at /docs
[INFO] [DOCS] Swagger UI accessed
[DEBUG] [DOCS] OpenAPI spec requested
[DEBUG] [DOCS] Endpoint reference requested
```

Check logs to verify docs are working:
```bash
tail -f error.log | grep "\[DOCS\]"
```

---

## 🐛 Troubleshooting

### Docs not showing at /docs

**Problem:** Page shows 404 error
**Solution:** 
1. Check `ENABLE_DOCS=true` in .env
2. Restart server: `npm run dev`
3. Check server logs for "Documentation endpoint enabled"

### Swagger UI won't load

**Problem:** Blank page or "Failed to load spec"
**Solution:**
1. Check browser console for errors (F12)
2. Verify `/api/docs/openapi.yaml` returns YAML content
3. Check that openapi.yaml file exists in `docs/` directory

### Headers not working in Swagger

**Problem:** Can't see x-service-key in Swagger UI
**Solution:**
1. Refresh browser page
2. Check browser network tab (F12 → Network)
3. Verify request includes `x-service-key` header

### Performance slow

**Problem:** Server is slow with docs enabled
**Solution:**
- Documentation only loads on `/docs` request
- No overhead during normal API requests
- If still slow, check: network/internet speed, CDN availability for Swagger UI

---

## Pop-up notifications (Web Push)

Qalox can show a pop-up on a phone or computer for a new chat message or a new bell notification, even when Qalox is closed. A person switches it on once on each device, from the portal. For this the server needs three settings. Without them pop-ups simply stay off: the app, chat and the bell work exactly as before, and nothing crashes.

### The three settings

| Variable | What it is |
|---|---|
| `VAPID_PUBLIC_KEY` | The public key: URL-safe base64, no `=` padding (87 characters). The portal asks the server for it and uses it to register a device. |
| `VAPID_PRIVATE_KEY` | The private key: URL-safe base64, no padding (43 characters). A secret. Never commit it, paste it into chat or print it in a log. |
| `VAPID_SUBJECT` | Who is sending, so a push service can contact you: `mailto:you@yourschool.com` or an `https://` address. Optional when `SCHOOL_PORTAL_URL` already starts with `https://` (that address is used). Set but wrong means pop-ups stay off. |

Make the key pair once, on any computer:

```bash
npx web-push generate-vapid-keys
```

It prints a public and a private key. Put them in the server's environment (the `.env` file locally, the host's environment settings in production), keep the private key out of Git, then restart the server. All servers behind the same app (and every deploy) must use the same pair.

### What a pop-up shows on a locked screen

Anyone who picks up the phone can read a pop-up, so by default it carries as little as possible: a title such as "New message", "Absence recorded" or "Payment received", and the line "Open Qalox to see the details." (for chat, "Open Qalox to read it."). Names, amounts, scores and chat text stay inside the bell and the chat. One exception: a **school notice** (Admin, Notices) is shown as the school wrote it, because the point of a notice is to be read.

To show the full text on lock screens instead (the sender's name and message for chat, the whole sentence for parent alerts), set an optional fourth variable and restart the server:

| Variable | What it does |
|---|---|
| `PUSH_SHOW_DETAILS` | `true` shows the full text of every pop-up. Unset, or anything else, keeps the private default above. |

### What the server says when it starts

One `[PUSH]` line, printed just before "Server is running on port ..." (both appear within the first moments after start). It names settings, never values.

| Line | Meaning |
|---|---|
| `[PUSH] Pop-up notifications are ON (VAPID keys loaded).` | Ready. |
| `[PUSH] Pop-up notifications are OFF: VAPID_PUBLIC_KEY is not set; ...` | Lists each setting that is missing or not valid, and what a valid one looks like. Pop-ups stay off until fixed. |
| `[PUSH] Pop-up notifications are OFF: VAPID_PRIVATE_KEY does not belong to VAPID_PUBLIC_KEY ...` | Each key looks fine alone, but they come from different pairs, so every push service would refuse the pop-ups. Pop-ups stay off (the portal shows no switch) until you generate one new pair and set both. |
| `[PUSH] A push service refused our VAPID keys ...` (while the server runs, at most once an hour) | The keys the server uses are not the ones the devices registered with, or are wrong. See "Changing the keys". |

### Check it is working

Each role has the same four endpoints under its own prefix: `/api/admin/push/...`, `/api/teacher/push/...`, `/api/student/push/...` and `/api/parent/push/...`, each with that role's normal sign-in (`Authorization: Bearer <token>`).

| Request | What it does |
|---|---|
| `GET /api/<role>/push/config` | `{ "success": true, "data": { "enabled": true, "publicKey": "..." } }`. `enabled: false` (with `publicKey: null`) means the server is not set up: read the boot line. |
| `POST /api/<role>/push/subscribe` | Registers this device: the body is the browser's `PushSubscription.toJSON()`. Answers `{ "subscribed": true }`, or 503 when the server is not set up. |
| `POST /api/<role>/push/unsubscribe` | Body `{ "endpoint": "..." }`. Removes that device, only for the person it belongs to. |
| `POST /api/<role>/push/test` | Sends a test pop-up to the caller's own devices: `{ "sent": <number of devices reached> }`. Once every 20 seconds per person. |

For example, with a teacher's token: `GET /api/teacher/push/config`. If it says `"enabled": true`, switch pop-ups on in the portal and press the test button.

### Good to know

- **Database.** Devices are stored in a new table, `push_subscriptions` (migration `20261226120000_push_subscriptions`). Run `npx prisma migrate deploy` when deploying. The `web-push` package is in `package.json`, so `npm ci` installs it.
- **One person per device.** A device belongs to one person at a time: if someone else signs in on the same browser and switches pop-ups on, the device moves to them. A person keeps at most 10 devices; registering an 11th removes their oldest.
- **A device's own keys** must have the exact shape browsers make (RFC 8291): `p256dh` is 65 bytes starting with 4 (87 characters) and `auth` is 16 bytes (22 characters), both URL-safe base64 without padding. Anything else is refused with a 400.
- **Only the browsers' own push services** are accepted as a device address (Chrome and Android: `fcm.googleapis.com`; Firefox: `push.services.mozilla.com`; Safari: `push.apple.com`; Edge: `notify.windows.com`). Anything else is refused with a 400, because the server calls that address.
- **HTTPS.** Browsers only offer pop-ups on `https://` pages (and `localhost`). iPhone and iPad only after Qalox is added to the Home Screen.
- **School notices.** Sending a notice from Admin, Notices (to everyone, parents, teachers or students) also puts it in the bell of each person it is addressed to, and sends a pop-up to those who have pop-ups on. Teachers and students get a normal bell entry; a parent gets one alert per parent (not one per child), filed under their first child. The "read" counts on the Notices page stay at 0, because the bell entries are not tied back to the notice. If saving the bell entries for one group fails, the notice itself is still sent and that group simply gets no pop-up.
- **Parent alerts.** Besides absence, low-grade and fee-reminder alerts, a parent now gets "Results published" (once per child per 10 minutes, for a child who has scores) and "Payment received" (when the parent paid online). Saving the register again while a child is still marked absent does not repeat the absence alert, the pop-up or the SMS.
- **Devices that are gone** (app removed, permission revoked) are forgotten automatically the first time a push service says so.
- **A school locked for non-payment** blocks every change by admins and teachers, including switching pop-ups on or off and the test button (they get a 402), until it is paid. Students and parents are not affected. Pop-ups already switched on keep arriving.

### Changing the keys

A device registers with the public key that was in use at the time, and only that key can reach it. If you change `VAPID_PUBLIC_KEY` or `VAPID_PRIVATE_KEY` later, **every device must register again**: each person switches pop-ups off and on once on each device. Until they do, the push services refuse the server's pop-ups and the `[PUSH] A push service refused our VAPID keys` line appears in the log. Do not change the keys without a reason; if a key leaks, generate a new pair and tell people to switch pop-ups off and on again.

---

## 📞 Support

**Getting Help:**
1. Check this file first (SETUP.md)
2. Review `docs/ENDPOINT_REFERENCE.md` for endpoint details
3. Check `docs/README.md` for documentation overview
4. Review server logs for errors

**Common Issues:**
- OpenAPI spec missing: Ensure `docs/openapi.yaml` exists
- Documentation middleware not loading: Check app.ts integration
- Wrong port: Verify `PORT` in .env (default: 3000)

---

## 📚 Related Files

- [Endpoint Reference](ENDPOINT_REFERENCE.md) - Complete endpoint documentation
- [OpenAPI Spec](openapi.yaml) - Machine-readable API specification
- [Documentation Index](README.md) - Overview of all documentation

---

## ✅ Checklist

- [ ] ENABLE_DOCS="true" set in .env
- [ ] Server started with `npm run dev`
- [ ] Can access http://localhost:3000/docs
- [ ] Swagger UI loads successfully
- [ ] Can see all 28 endpoints listed
- [ ] Can "Try it out" on an endpoint
- [ ] x-service-key header visible in requests

---

**Documentation System:** ✅ Active  
**Last Updated:** July 20, 2026  
**OpenAPI Version:** 3.0.0
