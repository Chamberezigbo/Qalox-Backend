require('dotenv').config();

const prisma = require("../res/util/prisma");
const r2Service = require("../res/Services/R2Service");
const { extractDominantColor } = require("../res/config/compress");

/**
 * One-off: every school already has a required, already-stored logo, but
 * `brandColor` didn't exist as a column until now. Run once after the
 * migration deploys so existing schools get themed immediately instead of
 * only future signups. Not a recurring job — schools onboarded after this
 * already get their brandColor set at signup time (schoolController.js).
 */
async function backfillSchoolBrandColors() {
  try {
    console.log("🎨 Backfilling brand colors for existing schools...");

    // `--recompute` re-reads every school's logo, not just the ones with no
    // colour yet. Run it once after the extraction algorithm changes so schools
    // coloured by the old one are re-derived. It only ever writes a colour it
    // actually found: a logo with no usable colour keeps whatever it had.
    const recompute = process.argv.includes("--recompute");
    const schools = await prisma.school.findMany({
      where: recompute ? { logoUrl: { not: null } } : { brandColor: null, logoUrl: { not: null } },
      select: { id: true, name: true, logoUrl: true, brandColor: true },
    });

    console.log(
      `Found ${schools.length} school(s) ${recompute ? "to recompute" : "needing a brand color"}.`,
    );

    let updated = 0;
    let skipped = 0;

    for (const school of schools) {
      try {
        if (!school.logoUrl.startsWith("r2:")) {
          console.log(`  - Skipping "${school.name}" (logoUrl isn't an r2: key)`);
          skipped++;
          continue;
        }

        const key = school.logoUrl.slice(3);
        const buffer = await r2Service.getObjectBuffer(key);
        const brandColor = await extractDominantColor(buffer);

        if (!brandColor) {
          console.log(`  - Skipping "${school.name}" (no usable color found in logo)`);
          skipped++;
          continue;
        }

        if (brandColor === school.brandColor) {
          console.log(`  = "${school.name}" unchanged (${brandColor})`);
          skipped++;
          continue;
        }

        await prisma.school.update({ where: { id: school.id }, data: { brandColor } });
        console.log(`  ✓ "${school.name}" ${school.brandColor ?? "(none)"} → ${brandColor}`);
        updated++;
      } catch (err) {
        console.error(`  ✗ Failed for "${school.name}":`, err.message);
        skipped++;
      }
    }

    console.log(`\n✅ Done. Updated ${updated}, skipped ${skipped}.`);
  } catch (err) {
    console.error("❌ Backfill failed:", err.message);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

backfillSchoolBrandColors();
