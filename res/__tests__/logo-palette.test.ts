// The logo's brand colour decides how a whole school's dashboard is themed, so
// the extractor is held to what a real school logo looks like: mostly white and
// black with a little colour, anti-aliased edges, sometimes transparent, sometimes
// tiny. The images below are drawn in memory (SVG -> PNG) so the tests need no
// fixture files and can't drift.
import sharp from "sharp";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { extractLogoPalette, extractDominantColor } = require("../config/compress");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { hexToRgb, rgbToHsl } = require("../util/colorMath");

const svg = (width: number, height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`;

const png = (markup: string) => sharp(Buffer.from(markup)).png().toBuffer();

const hsl = (hex: string) => rgbToHsl(hexToRgb(hex)) as [number, number, number];

describe("extractLogoPalette", () => {
  // Stands in for a school crest: white page, heavy black lettering and outline,
  // a small gold shape, and a few red-brown "book" details. The accent is tiny.
  // (This is a drawn look-alike, not the real CEST Joli Wellspring Academy file.)
  const crest = () =>
    png(
      svg(
        400,
        400,
        `<rect width="400" height="400" fill="#ffffff"/>
         <circle cx="200" cy="200" r="170" fill="none" stroke="#111111" stroke-width="14"/>
         <rect x="80" y="320" width="240" height="24" fill="#111111"/>
         <rect x="120" y="60" width="160" height="18" fill="#111111"/>
         <circle cx="200" cy="170" r="30" fill="#d9a21b"/>
         <rect x="150" y="230" width="42" height="26" fill="#8c3a2c"/>
         <rect x="208" y="230" width="42" height="26" fill="#8c3a2c"/>`,
      ),
    );

  it("finds the gold on a mostly white and black crest, and keeps it a clean gold", async () => {
    const { accent, hue, coverage } = await extractLogoPalette(await crest());

    expect(accent).not.toBeNull();
    const [h, s, l] = hsl(accent);
    expect(h).toBeGreaterThan(35);
    expect(h).toBeLessThan(50); // gold, not the red-brown at ~10 degrees
    expect(s).toBeGreaterThan(0.6); // not a muddy, washed-out average
    expect(l).toBeGreaterThan(0.35);
    expect(l).toBeLessThan(0.65);
    expect(hue).toBeCloseTo(h, -1);
    // It is a touch of colour, and the result says so.
    expect(coverage).toBeLessThan(0.08);
  });

  it("returns exactly one colour — the red-brown detail does not become a second accent", async () => {
    const result = await extractLogoPalette(await crest());
    expect(Object.keys(result).sort()).toEqual(["accent", "coverage", "hue"]);
    expect(typeof result.accent).toBe("string");
  });

  it("gives the same colour every time for the same logo", async () => {
    const buf = await crest();
    const a = await extractLogoPalette(buf);
    const b = await extractLogoPalette(buf);
    expect(b).toEqual(a);
  });

  it("returns null for a black-on-white logo", async () => {
    const buf = await png(
      svg(300, 300, `<rect width="300" height="300" fill="#fff"/><circle cx="150" cy="150" r="110" fill="none" stroke="#000" stroke-width="16"/><rect x="90" y="140" width="120" height="20" fill="#000"/>`),
    );
    expect((await extractLogoPalette(buf)).accent).toBeNull();
    expect(await extractDominantColor(buf)).toBeNull();
  });

  it("returns null for a grayscale logo with soft gray edges", async () => {
    const buf = await png(
      svg(300, 300, `<defs><radialGradient id="g"><stop offset="0" stop-color="#333"/><stop offset="1" stop-color="#ddd"/></radialGradient></defs><rect width="300" height="300" fill="#fff"/><circle cx="150" cy="150" r="120" fill="url(#g)"/>`),
    );
    expect((await extractLogoPalette(buf)).accent).toBeNull();
  });

  it("ignores transparent pixels instead of treating them as a colour", async () => {
    // No background at all: a blue block with a black outline on transparency.
    const buf = await png(
      svg(300, 300, `<rect x="60" y="60" width="180" height="180" fill="#1f5fbf" stroke="#000" stroke-width="10"/>`),
    );
    const { accent, coverage } = await extractLogoPalette(buf);
    const [h] = hsl(accent);
    expect(h).toBeGreaterThan(200);
    expect(h).toBeLessThan(230);
    expect(coverage).toBeGreaterThan(0.6); // measured against visible pixels only
  });

  it("does not let stray noise become the brand colour", async () => {
    // One red pixel on a big white page: below the share and pixel-count floors.
    const buf = await png(svg(400, 400, `<rect width="400" height="400" fill="#fff"/><rect x="200" y="200" width="1" height="1" fill="#ff0000"/>`));
    expect((await extractLogoPalette(buf)).accent).toBeNull();
  });

  it("returns one accent for a multicolour logo, not a blend", async () => {
    const buf = await png(
      svg(
        400,
        400,
        `<rect width="400" height="400" fill="#fff"/>
         <rect x="40" y="40" width="240" height="240" fill="#1b8a3a"/>
         <rect x="300" y="300" width="60" height="60" fill="#f08a00"/>
         <rect x="300" y="40" width="70" height="70" fill="#2a4bd6"/>`,
      ),
    );
    const { accent } = await extractLogoPalette(buf);
    const [h] = hsl(accent);
    expect(h).toBeGreaterThan(125); // the dominant green, not a green-orange-blue average
    expect(h).toBeLessThan(150);
  });

  it("keeps a red that straddles 0 degrees as one red", async () => {
    const buf = await png(
      svg(
        300,
        300,
        `<rect width="300" height="300" fill="#fff"/>
         <rect x="30" y="30" width="110" height="240" fill="#d62828"/>
         <rect x="150" y="30" width="110" height="240" fill="#d62855"/>`,
      ),
    );
    const { accent } = await extractLogoPalette(buf);
    const [h, s] = hsl(accent);
    // A naive hue average of 0 and 345 lands on ~170 (teal); this must stay red.
    expect(h < 15 || h > 340).toBe(true);
    expect(s).toBeGreaterThan(0.5);
  });

  it("is not pulled pale by anti-aliased edges", async () => {
    const buf = await png(svg(300, 300, `<rect width="300" height="300" fill="#fff"/><circle cx="150" cy="150" r="100.5" fill="#c0262d"/>`));
    const [, s, l] = hsl((await extractLogoPalette(buf)).accent);
    expect(s).toBeGreaterThan(0.6);
    expect(l).toBeLessThan(0.55);
  });

  it("handles a tiny logo without inventing colours by enlarging it", async () => {
    const buf = await png(svg(12, 12, `<rect width="12" height="12" fill="#fff"/><rect x="2" y="2" width="8" height="8" fill="#0f8b8d"/>`));
    const { accent } = await extractLogoPalette(buf);
    const [h] = hsl(accent);
    expect(h).toBeGreaterThan(170);
    expect(h).toBeLessThan(190);
  });

  it("returns null, without throwing, for a file that is not an image", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(extractLogoPalette(Buffer.from("definitely not an image"))).resolves.toEqual({ accent: null, hue: null, coverage: 0 });
    await expect(extractDominantColor(Buffer.alloc(0))).resolves.toBeNull();
    spy.mockRestore();
  });
});

// A white logo must never make the theme white — and neither may the logos
// that are white in all but name (cream, pale yellow, pastel pink, off-white).
// The mark is drawn on transparency, which is how a white logo is usually supplied.
const ring = (fill: string, background?: string) =>
  svg(
    300,
    300,
    `${background ? `<rect width="300" height="300" fill="${background}"/>` : ""}<circle cx="150" cy="150" r="110" fill="none" stroke="${fill}" stroke-width="22"/><rect x="100" y="135" width="100" height="30" fill="${fill}"/>`,
  );

describe("a white or white-ish logo never becomes the theme colour", () => {
  it.each([
    ["white", "#ffffff"],
    ["off-white", "#f8f8f8"],
    ["light gray", "#dddddd"],
    ["pale blue", "#e8f0ff"],
    ["cream", "#f5ecd0"],
    ["pale yellow", "#fff9c4"],
    ["pastel pink", "#fadadd"],
  ])("%s mark on transparency gives no accent", async (_name, colour) => {
    expect((await extractLogoPalette(await png(ring(colour)))).accent).toBeNull();
  });

  it("still finds the colour when a white logo sits on a coloured background", async () => {
    const { accent } = await extractLogoPalette(await png(ring("#ffffff", "#1a237e")));
    const [h, , l] = hsl(accent);
    expect(h).toBeGreaterThan(220);
    expect(h).toBeLessThan(245);
    expect(l).toBeLessThan(0.4); // the navy, not the white
  });

  it("never returns a near-white or near-black accent for any colour it does return", async () => {
    for (const colour of ["#fff9c4", "#f5ecd0", "#0a0a0f", "#0a0f2c", "#d9a31d", "#1a237e", "#ffeb3b", "#90caf9"]) {
      const { accent } = await extractLogoPalette(await png(ring(colour)));
      if (accent === null) continue;
      const [, , l] = hsl(accent);
      expect(l).toBeLessThanOrEqual(0.85);
      expect(l).toBeGreaterThanOrEqual(0.1);
    }
  });
});

describe("a logo that is one plain colour all over", () => {
  it.each([
    ["gold", "#d9a31d"],
    ["navy", "#1a237e"],
    ["red", "#c0262d"],
    ["teal", "#0f8b8d"],
  ])("keeps its %s as the accent (the logo is still shown on a contrasting plate)", async (_name, colour) => {
    const { accent, coverage } = await extractLogoPalette(await png(ring(colour)));
    expect(accent).toBe(colour);
    expect(coverage).toBeGreaterThan(0.95);
  });
});

// A transparent logo has to be flattened onto some background to be stored as a
// JPEG. That used to be black, which erased every dark single-colour logo.
describe("stored logos stay visible", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { processImageToBuffer } = require("../config/compress");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { contrastRatio } = require("../util/colorMath");

  /** Contrast between the stored image's corner (the background) and the middle of the mark. */
  const storedContrast = async (markup: string) => {
    const { buffer } = await processImageToBuffer(await png(markup));
    const { data, info } = await sharp(buffer).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number): [number, number, number] => {
      const i = (y * info.width + x) * info.channels;
      return [data[i], data[i + 1], data[i + 2]];
    };
    return contrastRatio(at(2, 2), at(Math.round(info.width / 2), Math.round(info.height / 2)));
  };

  it.each([
    ["black", "#000000"],
    ["near-black", "#111111"],
    ["navy", "#1a237e"],
    ["dark red", "#7a1020"],
    ["white", "#ffffff"],
    ["cream", "#f5ecd0"],
    ["pale yellow", "#fff9c4"],
    ["gold", "#d9a31d"],
    ["bright yellow", "#ffeb3b"],
  ])("a %s one-colour logo on transparency is not lost against its background", async (_name, colour) => {
    expect(await storedContrast(ring(colour))).toBeGreaterThanOrEqual(3);
  });

  it("leaves a logo that already has a background exactly as it was", async () => {
    const { buffer } = await processImageToBuffer(await png(ring("#ffffff", "#1a237e")));
    const { data } = await sharp(buffer).raw().toBuffer({ resolveWithObject: true });
    const [r, g, b] = [data[0], data[1], data[2]]; // top-left corner: the navy, untouched
    expect(r).toBeLessThan(60);
    expect(b).toBeGreaterThan(90);
    expect(g).toBeLessThan(70);
  });
});
