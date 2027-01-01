const crypto = require("crypto");
const sharp = require("sharp");
const logger = require("../config/logger");
const r2 = require("./R2Service");
const ExamPaperAi = require("./ExamPaperAiService");
const Structure = require("../util/lessonNoteStructure");

/**
 * The pictures of a lesson note: a teacher's own photo or drawing, or one the AI draws from the diagram's words.
 *
 * A picture is a file in storage, named by a key. The note only ever holds the key (diagram.imageKey); the link
 * to look at the file is made fresh each time the note is read, because such a link stops working after an hour.
 * Every file of one note lives under one folder, Structure.diagramPrefix(schoolId, noteId), so "is this picture
 * really this note's?" is a question about the start of a string.
 */

/** The picture as kept: turned upright, at most 1600 px on a side, as PNG. */
async function storePicture(schoolId, noteId, buffer) {
  const png = await sharp(buffer)
    .rotate()
    .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer();
  const key = `${Structure.diagramPrefix(schoolId, noteId)}${crypto.randomBytes(8).toString("hex")}.png`;
  await r2.uploadObject({ buffer: png, key, contentType: "image/png" });
  return key;
}

/** A fresh link for each key; a key whose link cannot be made is left out rather than failing the page. */
async function linksFor(keys) {
  const out = {};
  await Promise.all(
    [...new Set(keys)].map(async (key) => {
      try {
        out[key] = await r2.getPresignedUrl(key);
      } catch (error) {
        logger.warn("[LESSON_NOTE] Could not link a picture", { key, error: error.message });
      }
    })
  );
  return out;
}

/** Deletes files, one failure never stopping the rest: a file left behind costs nothing but space. */
async function deletePictures(keys) {
  await Promise.all(
    (keys || []).filter(Boolean).map((key) =>
      r2.deleteObject(key).catch((error) => logger.warn("[LESSON_NOTE] Could not delete a picture", { key, error: error.message }))
    )
  );
}

const DRAWING_STYLE =
  "A clear, clean, black-and-white educational line diagram for a school lesson, white background, no decorative colours, thin even lines, plain block-letter labels, each label joined to its part by a straight leader line, no other text.";

/** What the image model is asked to draw, built from the diagram's own words. */
function drawingPrompt(diagram) {
  const parts = [];
  if (diagram.title) parts.push(`Title of the diagram: ${diagram.title}.`);
  if (diagram.whatToDraw) parts.push(`It shows: ${diagram.whatToDraw}`);
  if (diagram.labels.length) {
    parts.push(
      `Label exactly these parts and no others, spelled exactly as written here: ${diagram.labels.join("; ")}.`
    );
  }
  parts.push("Make the drawing scientifically accurate and simple enough for students to copy.");
  return parts.join(" ");
}

/** Asks the image model for the picture. Throws an Error whose message is fit to show the teacher. */
async function drawPicture(diagram) {
  return ExamPaperAi.generateImage(drawingPrompt(diagram), { style: DRAWING_STYLE });
}

module.exports = { storePicture, linksFor, deletePictures, drawingPrompt, drawPicture };
