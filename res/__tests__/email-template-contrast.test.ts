// Branded emails fill a header band with the school's logo colour. The logo
// colour is not automatically a safe background for white text (gold, yellow) or
// a safe text colour on a white card, so the template picks both.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { brandedEmail, readableOn, readableAsTextOnWhite, emailBandColor } = require("../util/emailTemplate");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { hexToRgb, rgbToHsl, contrastRatio } = require("../util/colorMath");

const ratio = (a: string, b: string) => contrastRatio(hexToRgb(a), hexToRgb(b));
const hue = (hex: string) => rgbToHsl(hexToRgb(hex))[0] as number;

const COLOURS = ["#d9a31d", "#ffeb3b", "#f0c090", "#39ff14", "#d62828", "#1a237e", "#0f8b8d", "#ff5722", "#2f6fd0"];

describe("branded email colours", () => {
  it.each(["#1a237e", "#8c3a2c", "#101030"])("puts white lettering on the dark header %s", (color) => {
    expect(readableOn(color)).toBe("#ffffff");
  });

  it.each(["#d9a31d", "#ffeb3b", "#f0c090", "#39ff14"])("puts near-black lettering on the light header %s", (color) => {
    expect(readableOn(color)).toBe("#111827");
  });

  it.each(COLOURS)("header lettering is readable on the band for %s (>= 4.5:1)", (color) => {
    const band = emailBandColor(color);
    expect(ratio(band, readableOn(band))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(["#d9a31d", "#ffeb3b", "#1a237e", "#8c3a2c"])("keeps %s exactly as the logo has it when lettering already works", (color) => {
    expect(emailBandColor(color)).toBe(color);
  });

  it("deepens a mid-tone band, keeping its hue, only when neither lettering colour would pass", () => {
    const band = emailBandColor("#0f8b8d"); // 4.0:1 with white, 4.3:1 with near-black
    expect(band).not.toBe("#0f8b8d");
    expect(Math.abs(hue(band) - hue("#0f8b8d"))).toBeLessThan(5);
  });

  it.each(COLOURS)("the heading in %s is readable on the white card (>= 4.5:1)", (color) => {
    expect(ratio(readableAsTextOnWhite(color), "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });

  it("leaves a colour that already reads on white alone", () => {
    expect(readableAsTextOnWhite("#1a237e")).toBe("#1a237e");
  });

  it("renders a gold school's email with a gold band, dark lettering and a readable heading", () => {
    const html: string = brandedEmail({ schoolName: "Gold School", brandColor: "#d9a31d", title: "Fee receipt", bodyHtml: "<p>Hi</p>" });
    expect(html).toContain("background:#d9a31d");
    expect(html).toMatch(/color:#111827;font-size:16px;font-weight:bold;">Gold School/);
    const heading = /<h2 style="margin:0 0 16px;color:(#[0-9a-f]{6});/.exec(html)?.[1] as string;
    expect(ratio(heading, "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });

  it("shows the logo on its own, straight on the band, with no plate or box around it", () => {
    const html: string = brandedEmail({ schoolName: "Gold School", logoUrl: "https://cdn.example/logo.jpeg", brandColor: "#d9a31d", title: "Notice", bodyHtml: "" });
    // The <img> is a direct child of the band's cell: no nested table, no backing cell.
    expect(html).toMatch(/<td style="background:#d9a31d;padding:24px 28px;text-align:center;">\s*<img src="https:\/\/cdn\.example\/logo\.jpeg"/);
    expect(html).not.toContain("padding:6px");
    expect(html).not.toMatch(/<td[^>]*background:#ffffff[^>]*>\s*<img/);
  });

  it("renders no logo at all when the school has none", () => {
    const html: string = brandedEmail({ schoolName: "Plain", brandColor: "#d9a31d", title: "Notice", bodyHtml: "" });
    expect(html).not.toContain("<img");
  });

  it("falls back to the default indigo with white lettering when a school has no colour", () => {
    const html: string = brandedEmail({ schoolName: "Plain School", brandColor: null, title: "Notice", bodyHtml: "" });
    expect(html).toContain("background:#1a237e");
    expect(html).toMatch(/color:#ffffff;font-size:16px;font-weight:bold;">Plain School/);
  });
});
