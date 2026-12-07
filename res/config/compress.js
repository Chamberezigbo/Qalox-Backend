const sharp = require("sharp");
const fs = require("fs").promises;
const path = require("path");
const { rgbToHex, rgbToHsl } = require("../util/colorMath");

// Allowed MIME types
const allowedMimeTypes = ["image/jpeg", "image/png", "image/jpg"];

// ── Flattening transparent logos ────────────────────────────────────────────
//
// JPEG has no transparency, so a transparent PNG has to be painted onto some
// background. Doing nothing paints it BLACK, which makes a black or dark-navy
// logo (any one-colour logo that is dark) disappear completely in the stored
// file. Instead the background is chosen to contrast with the logo itself:
// light artwork (white, cream, yellow, gold) goes on dark, dark artwork on white.
const FLATTEN_LIGHT = "#ffffff";
const FLATTEN_DARK = "#111827";
const FLATTEN_SAMPLE = 96; // longest side the logo is sampled at
const FLATTEN_MIN_CONTRAST = 3; // WCAG's floor for graphical objects
const FLATTEN_MIN_TRANSPARENT = 0.01; // under 1% see-through: nothing shows through, leave it be

const channelLum = (v) => {
  v /= 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const relLuminance = (r, g, b) => 0.2126 * channelLum(r) + 0.7152 * channelLum(g) + 0.0722 * channelLum(b);
const ratioFromLuminance = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/**
 * Picks the colour a transparent logo should be flattened onto: the candidate
 * background (white or near-black) that leaves the smaller share of the logo's
 * visible pixels below 3:1 contrast. Opaque images are unaffected by the answer.
 *
 * @param {Buffer} buffer - the original uploaded image
 * @returns {Promise<string>} "#rrggbb"
 */
const chooseFlattenBackground = async (buffer) => {
  try {
    const { data, info } = await sharp(buffer)
      .resize(FLATTEN_SAMPLE, FLATTEN_SAMPLE, { fit: "inside", withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const lightLum = relLuminance(255, 255, 255);
    const darkLum = relLuminance(17, 24, 39);
    let total = 0;
    let transparent = 0;
    let lostOnLight = 0;
    let lostOnDark = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      total++;
      const a = data[i + 3];
      if (a < 250) transparent++;
      if (a < MIN_ALPHA) continue; // see-through pixels are not "the logo"
      const lum = relLuminance(data[i], data[i + 1], data[i + 2]);
      if (ratioFromLuminance(lum, lightLum) < FLATTEN_MIN_CONTRAST) lostOnLight++;
      if (ratioFromLuminance(lum, darkLum) < FLATTEN_MIN_CONTRAST) lostOnDark++;
    }
    if (total === 0 || transparent / total < FLATTEN_MIN_TRANSPARENT) return FLATTEN_LIGHT;
    return lostOnDark < lostOnLight ? FLATTEN_DARK : FLATTEN_LIGHT;
  } catch {
    return FLATTEN_LIGHT;
  }
};

/** Shared by both entry points: resize, flatten onto a contrasting background, encode as JPEG. */
const toJpegPipeline = async (buffer) =>
  sharp(buffer)
    .resize(800, 800, { fit: "inside" }) // Resize within 800x800
    .flatten({ background: await chooseFlattenBackground(buffer) })
    .toFormat("jpeg", { quality: 80 }); // Convert to JPEG with 80% quality

const processImage = async (buffer, folder, filename) => {
  const outputDir = path.join(__dirname, "..", "uploads", folder);
  const filePath = path.join(outputDir, filename);

  // Ensure the output directory exists
  await fs.mkdir(outputDir, { recursive: true });

  try {
    // Use sharp metadata to validate the image buffer
    const metadata = await sharp(buffer).metadata();

    if (!allowedMimeTypes.includes(`image/${metadata.format}`)) {
      throw new Error("Invalid image format");
    }

    // Process the image
    await (await toJpegPipeline(buffer)).toFile(filePath);

    return `/uploads/${folder}/${filename}`; // Return the URL
  } catch (err) {
    console.error("Error processing image:", err.message);
    throw new Error("Image processing failed");
  }
};

/**
 * Same validation/resize/convert as processImage, but returns the processed
 * buffer instead of writing to local disk — for callers uploading to R2.
 * @param {Buffer} buffer
 * @returns {Promise<{buffer: Buffer, contentType: string}>}
 */
const processImageToBuffer = async (buffer) => {
  try {
    const metadata = await sharp(buffer).metadata();

    if (!allowedMimeTypes.includes(`image/${metadata.format}`)) {
      throw new Error("Invalid image format");
    }

    const processedBuffer = await (await toJpegPipeline(buffer)).toBuffer();

    return { buffer: processedBuffer, contentType: "image/jpeg" };
  } catch (err) {
    console.error("Error processing image:", err.message);
    throw new Error("Image processing failed");
  }
};

// ── Logo palette extraction ─────────────────────────────────────────────────
//
// What the old version did: bucket every non-gray pixel into a coarse RGB grid
// and return the single most common bucket. That has three problems for a
// school logo, which is usually white, black, and a *little* colour:
//   - "most common bucket" is an accident of how the RGB grid is cut, so one
//     gold stroke could be split across two buckets and lose to a red-brown
//     bucket that happened to stay whole;
//   - anti-aliased edges (colour blended with white) and JPEG noise were
//     counted as if they were real colours;
//   - nothing said how much colour was "enough" to be a brand colour at all.
//
// What this does instead: judge colour by HUE. Each usable pixel votes for its
// hue, weighted by how vivid it is (so a pale anti-aliased edge counts for far
// less than the solid colour next to it). The votes are smoothed around the
// colour wheel, the strongest hue wins, and the colour returned is the
// vividness-weighted average of the pixels that share that hue. Same logo in,
// same colour out — there is no randomness anywhere.

const PALETTE_GRID = 128; // longest side the logo is sampled at
// HSL lightness above this is "paper", not colour. 0.85 (not 0.92) so that a
// white-ish logo in cream, pale yellow or pastel pink is treated like a white
// one: its colour is never picked, so the theme can't end up paper-coloured.
const NEAR_WHITE = 0.85;
const NEAR_BLACK = 0.1; // ...and below this is "ink"
const MIN_CHROMA = 24; // (max-min channel) under this is a gray, however tinted
const MIN_ALPHA = 128; // half-transparent edges and up still count
const HUE_SMOOTHING = 12; // degrees either side that a vote also counts for
const HUE_CLUSTER = 20; // degrees either side of the winning hue that belong to it
const MIN_SHARE = 0.004; // winning colour must cover at least 0.4% of the visible logo
const MIN_PIXELS = 3; // ...and at least this many sampled pixels (tiny-logo guard)

/** Smallest angle between two hues, in degrees (0-180). */
const hueDistance = (a, b) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/**
 * Finds the one colour in a logo that is worth theming a UI with.
 *
 * Runs on the ORIGINAL uploaded buffer, not the JPEG-converted one from
 * processImageToBuffer — a transparent PNG's background gets flattened to
 * black by that conversion, which would otherwise look like a real colour.
 *
 * White, black and gray never become the accent (they are kept out of the
 * vote entirely) — the interface supplies its own neutrals, so a logo can't
 * make them worse. A logo with no real colour returns { accent: null } and
 * the caller falls back to the default theme.
 *
 * @param {Buffer} buffer - the original (pre-conversion) uploaded image buffer
 * @returns {Promise<{ accent: string | null, hue: number | null, coverage: number }>}
 *   accent: "#rrggbb" or null. hue: its hue in degrees. coverage: the share of
 *   the logo's visible pixels that carry this colour (0-1), so callers/tests
 *   can tell a logo that is mostly this colour from one with a touch of it.
 */
const extractLogoPalette = async (buffer) => {
  const none = { accent: null, hue: null, coverage: 0 };
  try {
    const { data, info } = await sharp(buffer)
      // Never enlarge: a 16px logo upscaled with interpolation would invent
      // blended colours that were never in the artwork.
      .resize(PALETTE_GRID, PALETTE_GRID, { fit: "inside", withoutEnlargement: true, kernel: "mitchell" })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const hueVotes = new Array(360).fill(0);
    const pixels = []; // only the pixels that may vote: [r, g, b, hue, weight]
    let visible = 0;

    for (let i = 0; i < data.length; i += info.channels) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];

      if (a < MIN_ALPHA) continue; // transparent — not part of the visible mark
      visible++;

      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      if (chroma < MIN_CHROMA) continue; // white, black or gray
      const [h, , l] = rgbToHsl([r, g, b]);
      if (l > NEAR_WHITE || l < NEAR_BLACK) continue;

      // Vivid = strongly coloured AND neither washed out nor murky. A pale
      // anti-aliased edge or a dark shadow scores low; solid colour scores high.
      const weight = (chroma / 255) * (1 - Math.abs(2 * l - 1));
      pixels.push([r, g, b, h, weight]);
      hueVotes[Math.floor(h) % 360] += weight;
    }

    if (visible === 0 || pixels.length === 0) return none;

    // Smooth the votes around the wheel so one real colour isn't split in two
    // by where a bin edge happens to fall (gold straddles 45 degrees).
    let bestHue = -1;
    let bestScore = 0;
    for (let h = 0; h < 360; h++) {
      let score = 0;
      for (let d = -HUE_SMOOTHING; d <= HUE_SMOOTHING; d++) {
        const falloff = 1 - Math.abs(d) / (HUE_SMOOTHING + 1); // triangular
        score += hueVotes[(h + d + 360) % 360] * falloff;
      }
      if (score > bestScore) {
        bestScore = score;
        bestHue = h;
      }
    }
    if (bestHue < 0) return none;

    // Average the pixels that share the winning hue, favouring the vivid core.
    let wSum = 0;
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let count = 0;
    for (const [r, g, b, h, w] of pixels) {
      if (hueDistance(h, bestHue) > HUE_CLUSTER) continue;
      const ww = w * w;
      wSum += ww;
      rSum += r * ww;
      gSum += g * ww;
      bSum += b * ww;
      count++;
    }

    // Too little of it to be the logo's colour: stray anti-aliasing or noise.
    if (count < MIN_PIXELS || count / visible < MIN_SHARE || wSum === 0) return none;

    const averaged = [rSum / wSum, gSum / wSum, bSum / wSum];
    // The average of acceptable pixels is acceptable too, but check the result
    // itself so nothing near-white or near-black can ever be returned.
    const [, , avgLightness] = rgbToHsl(averaged);
    if (avgLightness > NEAR_WHITE || avgLightness < NEAR_BLACK) return none;

    const accent = rgbToHex(averaged);
    return { accent, hue: bestHue, coverage: count / visible };
  } catch (err) {
    console.error("Error extracting logo palette:", err.message);
    return none;
  }
};

/**
 * The logo's brand colour as a "#rrggbb" string, or null when the logo has no
 * real colour (pure black-on-white, grayscale) or can't be read. Callers store
 * this on School/Campus.brandColor and should leave it unset on null.
 *
 * Kept under its original name and return type so every existing caller (school
 * signup, logo change, the backfill script) picks up the better algorithm
 * without changing.
 *
 * @param {Buffer} buffer - the original (pre-conversion) uploaded image buffer
 * @returns {Promise<string|null>}
 */
const extractDominantColor = async (buffer) => (await extractLogoPalette(buffer)).accent;

module.exports = processImage;
module.exports.processImageToBuffer = processImageToBuffer;
module.exports.extractDominantColor = extractDominantColor;
module.exports.extractLogoPalette = extractLogoPalette;
