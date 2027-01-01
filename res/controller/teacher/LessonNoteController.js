const crypto = require("crypto");
const prisma = require("../../util/prisma");
const logger = require("../../config/logger");
const AiCreditService = require("../../Services/AiCreditService");
const AiGenerationWorker = require("../../Services/AiGenerationWorker");
const GeminiTextService = require("../../Services/GeminiTextService");
const LessonNoteGenerator = require("../../Services/LessonNoteGenerator");
const { getAiCreditsStatusForSchool } = require("../../util/getAiCreditsAllowanceForSchool");
const { buildSchemeWindow } = require("../../util/schemeWindow");
const { readLessonInput } = require("../../util/lessonNoteRequest");
const Structure = require("../../util/lessonNoteStructure");
const DiagramPictures = require("../../Services/LessonNoteDiagramService");
const r2 = require("../../Services/R2Service");

/**
 * AI lesson notes for teachers, grounded in the school's Scheme of Work.
 *
 * Generation is asynchronous: the request reserves credits, creates a job and
 * returns immediately, and the client polls. A 20-second Gemini call behind a
 * synchronous request would sit on a connection and time out on most proxies.
 */

/** A teacher may only generate for a class+subject they actually teach. */
async function assertTeaches(staffId, classId, subjectId) {
  const taught = await prisma.teacherAssignment.findFirst({
    where: { staffId, classId, subjectId },
  });
  if (!taught) {
    const error = new Error("You do not teach this subject in this class");
    error.statusCode = 403;
    throw error;
  }
}

/** Independent of the credit balance — a backstop against a loop or a stuck client. */
const MAX_JOBS_PER_TEACHER_PER_DAY = 20;

/**
 * POST /api/teacher/lesson-notes/generate
 * Body: { classId, subjectId, weekNumber?, topic?, subTopic?, lessonDate?, duration?, weekRange?, referenceBook? }
 * At least one of weekNumber, topic and weekRange is needed: without any of them the AI would have
 * to guess which week of the scheme the lesson belongs to.
 */
exports.generateLessonNote = async (req, res, next) => {
  try {
    const staffId = req.staffId;
    const schoolId = req.schoolId;
    const { classId, subjectId } = req.body;
    const lesson = readLessonInput(req.body);

    if (!classId || !subjectId) {
      return res.status(400).json({
        success: false,
        message: "classId and subjectId are required",
        code: "INVALID_REQUEST",
      });
    }

    if (!lesson.weekNumber && !lesson.topic && !lesson.weekRange) {
      return res.status(400).json({
        success: false,
        message: "Choose the week or type the topic, so the note matches your scheme of work.",
        code: "INVALID_REQUEST",
      });
    }

    await assertTeaches(staffId, Number(classId), Number(subjectId));

    // One in-flight job per teacher: without this, a double-click reserves
    // credits twice for the same intent.
    const inFlight = await prisma.aiGenerationJob.findFirst({
      where: { staffId, status: { in: ["queued", "processing"] } },
      select: { id: true },
    });
    if (inFlight) {
      return res.status(409).json({
        success: false,
        message: "You already have a generation running. Wait for it to finish before starting another.",
        code: "GENERATION_IN_PROGRESS",
        data: { jobId: inFlight.id },
      });
    }

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const todayCount = await prisma.aiGenerationJob.count({
      where: { staffId, createdAt: { gte: since } },
    });
    if (todayCount >= MAX_JOBS_PER_TEACHER_PER_DAY) {
      return res.status(429).json({
        success: false,
        message: `You've reached the daily limit of ${MAX_JOBS_PER_TEACHER_PER_DAY} generations. Try again tomorrow.`,
        code: "DAILY_LIMIT_REACHED",
      });
    }

    const activeTerm = await prisma.academicTerm.findFirst({
      where: { schoolId, isActive: true },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (!activeTerm) {
      return res.status(400).json({
        success: false,
        message: "No active term is set for your school.",
        code: "NO_ACTIVE_TERM",
      });
    }

    // Grounding is required: without a scheme of work there is nothing to
    // generate from, and an ungrounded prompt produces generic filler.
    const scheme = await prisma.schemeOfWork.findFirst({
      where: {
        schoolId,
        classId: Number(classId),
        subjectId: Number(subjectId),
        academicTermId: activeTerm.id,
        status: "active",
      },
      select: { id: true, extractedText: true, extractedTextStatus: true },
    });

    if (!scheme) {
      return res.status(404).json({
        success: false,
        message:
          "No scheme of work has been uploaded for this class and subject this term. Upload one first, or ask your admin to.",
        code: "SCHEME_OF_WORK_NOT_FOUND",
      });
    }
    if (scheme.extractedTextStatus !== "ready") {
      return res.status(400).json({
        success: false,
        message:
          "The scheme of work for this class and subject couldn't be read. Replace it with a PDF or clearer photos.",
        code: "SCHEME_OF_WORK_UNREADABLE",
      });
    }

    // Reserve against the worst case: the part of the scheme actually being sent, the instructions,
    // and the full output ceiling of the note plus its answer check. Real usage comes back smaller
    // and is refunded.
    const window = buildSchemeWindow(scheme.extractedText, lesson);
    const { inputTokens: estimatedInputTokens, outputTokens: estimatedOutputTokens } =
      LessonNoteGenerator.reservationEstimate({ schemeChars: window.text.length });
    const credits = AiCreditService.creditsForTokens({
      inputTokens: estimatedInputTokens,
      outputTokens: estimatedOutputTokens,
    });

    // Throws (402/403-ish) before any job exists if the school can't afford it.
    const { reserved } = await AiCreditService.reserveCredits(schoolId, credits);

    let job;
    try {
      job = await prisma.aiGenerationJob.create({
        data: {
          id: `aig_${crypto.randomBytes(12).toString("hex")}`,
          schoolId,
          staffId,
          jobType: "lesson_note",
          schemeOfWorkId: scheme.id,
          classId: Number(classId),
          subjectId: Number(subjectId),
          academicTermId: activeTerm.id,
          inputParamsJson: JSON.stringify({
            topic: lesson.topic,
            subTopic: lesson.subTopic,
            weekNumber: lesson.weekNumber,
            weekRange: lesson.weekRange,
            lessonDate: lesson.lessonDate,
            duration: lesson.duration,
            referenceBook: lesson.referenceBook,
          }),
          status: "queued",
          // Recorded per job so a later model swap cannot change how history is
          // read. Without this every row took the schema default, which named
          // gemini-2.0-flash while production was already running 2.5 Flash.
          model: GeminiTextService.getNoteModel(),
          estimatedInputTokens,
          estimatedOutputTokens,
          creditsReserved: reserved,
        },
      });
    } catch (createError) {
      // No job means nothing will ever settle this reservation, so it is handed back here.
      await AiCreditService.refundCredits(schoolId, reserved).catch((refundError) =>
        logger.error("[LESSON_NOTE] Refund failed — school may be over-charged", { schoolId, reserved, error: refundError.message })
      );
      throw createError;
    }

    setImmediate(() => {
      AiGenerationWorker.processJob({ jobId: job.id }).catch((error) => {
        logger.error("[LESSON_NOTE] Worker crashed", { jobId: job.id, error: error.message });
      });
    });

    return res.status(202).json({
      success: true,
      message: "Generation started",
      data: { jobId: job.id, creditsReserved: reserved },
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, message: err.message });
    }
    logger.error("[LESSON_NOTE] Generation request failed", { error: err.message });
    next(err);
  }
};

/** GET /api/teacher/lesson-notes/generate/:jobId — polled while generating. */
exports.getGenerationStatus = async (req, res, next) => {
  try {
    const job = await prisma.aiGenerationJob.findFirst({
      where: { id: req.params.jobId, staffId: req.staffId },
      select: {
        id: true,
        status: true,
        stage: true,
        progress: true,
        errorMessage: true,
        creditsCharged: true,
        resultLessonNoteId: true,
        resultTestId: true,
      },
    });

    if (!job) {
      return res.status(404).json({ success: false, message: "Generation not found" });
    }

    return res.status(200).json({ success: true, data: job });
  } catch (err) {
    next(err);
  }
};

/** GET /api/teacher/lesson-notes */
exports.listLessonNotes = async (req, res, next) => {
  try {
    // Every column but the structured copy, which is as long as the note itself and is not drawn in a list:
    // whether a note has one is asked separately, a question the database can answer without reading it.
    const [notes, structuredRows] = await Promise.all([
      prisma.lessonNote.findMany({
        where: { staffId: req.staffId },
        select: {
          id: true,
          schoolId: true,
          classId: true,
          subjectId: true,
          academicTermId: true,
          staffId: true,
          schemeOfWorkId: true,
          generationJobId: true,
          title: true,
          topic: true,
          objectivesJson: true,
          content: true,
          status: true,
          source: true,
          createdAt: true,
          updatedAt: true,
          class: { select: { id: true, name: true, customName: true } },
          subject: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.lessonNote.findMany({
        where: { staffId: req.staffId, structuredJson: { not: null } },
        select: { id: true },
      }),
    ]);
    const structuredIds = new Set(structuredRows.map((row) => row.id));

    // content can be long and no list view renders it.
    return res.status(200).json({
      success: true,
      data: notes.map(({ content, ...rest }) => ({
        ...rest,
        hasContent: Boolean(content?.trim()),
        isStructured: structuredIds.has(rest.id),
      })),
    });
  } catch (err) {
    next(err);
  }
};

/** GET /api/teacher/lesson-notes/:id */
exports.getLessonNote = async (req, res, next) => {
  try {
    const note = await prisma.lessonNote.findFirst({
      where: { id: Number(req.params.id), staffId: req.staffId },
      include: {
        class: { select: { id: true, name: true, customName: true } },
        subject: { select: { id: true, name: true } },
      },
    });

    if (!note) return res.status(404).json({ success: false, message: "Lesson note not found" });

    // The chat this note was written from, if any: it is what "ask AI to change
    // this note" talks to.
    const chat = await prisma.lessonNoteChat.findFirst({
      where: { lessonNoteId: note.id, staffId: req.staffId },
      select: { id: true },
    });

    // A link to look at each picture, made now because it stops working after an hour. The note keeps only the keys.
    let diagramImages = {};
    if (note.structuredJson) {
      try {
        const keys = Structure.pictureKeys(JSON.parse(note.structuredJson));
        diagramImages = await DiagramPictures.linksFor(keys.filter((k) => k.startsWith(Structure.diagramPrefix(note.schoolId, note.id))));
      } catch {
        // A damaged copy is reported where it is edited; here the note simply has no pictures to show.
      }
    }
    return res.status(200).json({ success: true, data: { ...note, chatId: chat?.id ?? null, diagramImages } });
  } catch (err) {
    next(err);
  }
};

/** What a section-by-section save turns into: the cleaned structure and the three older columns derived from it. */
function prepareStructuredEdit(storedJson, edited, storedTitle, prefix = "") {
  if (!storedJson) {
    return {
      error: "This note was written in the old format and cannot be edited by section.",
    };
  }

  // A save carries the whole note. A partial one (a screen out of step with the server) would otherwise
  // blank every section it left out, with no way back.
  const wholeNote =
    edited &&
    typeof edited === "object" &&
    !Array.isArray(edited) &&
    edited.info &&
    typeof edited.info === "object" &&
    Array.isArray(edited.objectives) &&
    Array.isArray(edited.presentation);
  if (!wholeNote) {
    return { error: "The edited note is incomplete, so it was not saved. Refresh the page and try again." };
  }

  let sizeOfEdit = 0;
  try {
    sizeOfEdit = JSON.stringify(edited).length;
  } catch {
    return { error: "The edited note could not be read." };
  }
  if (sizeOfEdit > Structure.MAX_STRUCTURED_JSON_CHARS) {
    return { error: "This note is too long to save. Shorten it and try again." };
  }

  let stored = null;
  try {
    stored = JSON.parse(storedJson);
  } catch {
    stored = null;
  }
  if (!stored || typeof stored !== "object") {
    return { error: "The saved copy of this note is damaged, so it cannot be edited by section." };
  }

  const merged = Structure.applyTeacherEdits(stored, edited);
  if (!merged) return { error: "The edited note could not be read." };

  if (Structure.noteTextLength(merged) === 0) {
    return { error: "The edited note has no text in it, so it was not saved." };
  }
  // A note keeps its title: only a new, non-empty title replaces it.
  if (!merged.title && storedTitle) merged.title = Structure.cleanText(storedTitle, Structure.LIMITS.title);

  // A picture can only be one stored under THIS note's folder; a key from anywhere else is dropped, not trusted.
  Structure.keepPicturesUnder(merged, prefix || "\u0000never");
  // Pictures the note had and no longer has (a diagram deleted, a picture removed) are files to delete once the save is safe.
  const kept = new Set(Structure.pictureKeys(merged));
  const removedPictures = Structure.pictureKeys(stored).filter((key) => !kept.has(key));

  return { merged, legacy: Structure.toLegacyFields(merged), removedPictures };
}

/**
 * PATCH /api/teacher/lesson-notes/:id
 * Edits and/or approves. Editing AI output marks it as teacher-edited, so the
 * difference between untouched AI text and reviewed text stays visible.
 *
 * A note written as sections (structuredJson) is edited by sending `structured`;
 * the server then rewrites the markdown copy and the objectives from it, and the
 * `content` / `objectives` fields sent alongside are ignored. An older note has no
 * sections and is edited through `content` / `objectives` exactly as before.
 */
exports.updateLessonNote = async (req, res, next) => {
  try {
    const { title, content, objectives, status, structured } = req.body;

    const existing = await prisma.lessonNote.findFirst({
      where: { id: Number(req.params.id), staffId: req.staffId },
      select: { id: true, schoolId: true, source: true, title: true, content: true, objectivesJson: true, structuredJson: true },
    });
    if (!existing) return res.status(404).json({ success: false, message: "Lesson note not found" });

    if (status && !["draft", "final"].includes(status)) {
      return res.status(400).json({ success: false, message: "status must be draft or final" });
    }

    let edit = null;
    if (structured !== undefined && structured !== null) {
      edit = prepareStructuredEdit(existing.structuredJson, structured, existing.title, Structure.diagramPrefix(existing.schoolId, existing.id));
      if (edit.error) return res.status(400).json({ success: false, message: edit.error });
    }

    // A note kept as sections has its text in structuredJson; title, content and objectives are copies made from
    // it. Saving a copy on its own would leave the sections as they were and the edit would vanish the next time
    // they are read, so it is refused. Only a screen that has not been updated does this. Sending the copies back
    // unchanged, as such a screen does when it only approves the note, is harmless and still allowed.
    const sectionsOnly = Boolean(existing.structuredJson) && edit === null;
    if (sectionsOnly) {
      const copyEdited =
        (title !== undefined && title !== existing.title) ||
        (content !== undefined && content !== existing.content) ||
        (objectives !== undefined && JSON.stringify(objectives) !== existing.objectivesJson);
      if (copyEdited) {
        return res.status(409).json({
          success: false,
          code: "NOTE_EDITED_BY_SECTION",
          message: "This lesson note is edited section by section now. Refresh the page, then make your change again.",
        });
      }
    }

    const contentChanged = content !== undefined || edit !== null;
    const note = await prisma.lessonNote.update({
      where: { id: existing.id },
      data: sectionsOnly
        ? { ...(status !== undefined && { status }) }
        : edit
        ? {
            title: edit.legacy.title.slice(0, 255),
            topic: edit.merged.info.topic.slice(0, 255) || null,
            content: edit.legacy.content,
            objectivesJson: JSON.stringify(edit.legacy.objectives),
            structuredJson: JSON.stringify(edit.merged),
            ...(status !== undefined && { status }),
            ...(existing.source === "ai_generated" && { source: "ai_generated_edited" }),
          }
        : {
            ...(title !== undefined && { title }),
            ...(content !== undefined && { content }),
            ...(objectives !== undefined && { objectivesJson: JSON.stringify(objectives) }),
            ...(status !== undefined && { status }),
            ...(contentChanged &&
              existing.source === "ai_generated" && { source: "ai_generated_edited" }),
          },
    });

    // The save went through, so the pictures it no longer uses can go.
    if (edit?.removedPictures?.length) await DiagramPictures.deletePictures(edit.removedPictures);

    return res.status(200).json({ success: true, message: "Lesson note updated", data: note });
  } catch (err) {
    next(err);
  }
};

/** DELETE /api/teacher/lesson-notes/:id */
exports.deleteLessonNote = async (req, res, next) => {
  try {
    const existing = await prisma.lessonNote.findFirst({
      where: { id: Number(req.params.id), staffId: req.staffId },
      select: { id: true, schoolId: true, structuredJson: true },
    });
    if (!existing) return res.status(404).json({ success: false, message: "Lesson note not found" });

    await prisma.lessonNote.delete({ where: { id: existing.id } });

    // Its pictures are of no use to anyone now.
    try {
      const prefix = Structure.diagramPrefix(existing.schoolId, existing.id);
      await DiagramPictures.deletePictures(Structure.pictureKeys(JSON.parse(existing.structuredJson || "null")).filter((k) => k.startsWith(prefix)));
    } catch {
      // An unreadable copy has nothing to clean up.
    }
    return res.status(200).json({ success: true, message: "Lesson note deleted" });
  } catch (err) {
    next(err);
  }
};

// ---------------------------------------------------------------------------
// Pictures for the diagrams of a note
// ---------------------------------------------------------------------------

/** The teacher's own structured note, or a response already sent. */
async function ownStructuredNote(req, res) {
  const note = await prisma.lessonNote.findFirst({
    where: { id: Number(req.params.id), staffId: req.staffId },
    select: { id: true, schoolId: true, structuredJson: true },
  });
  if (!note) {
    res.status(404).json({ success: false, message: "Lesson note not found" });
    return null;
  }
  if (!note.structuredJson) {
    res.status(400).json({ success: false, message: "Pictures can only be added to a note written in sections." });
    return null;
  }
  return note;
}

/**
 * POST /api/teacher/lesson-notes/:id/diagram-images  (multipart: image)
 * Stores the teacher's own picture and returns its key and a link. The note itself is not changed here: the key
 * goes into the diagram and is saved with the rest of the note, which is where it is checked.
 */
exports.uploadDiagramImage = async (req, res, next) => {
  try {
    const note = await ownStructuredNote(req, res);
    if (!note) return undefined;
    if (!req.file) return res.status(400).json({ success: false, message: "Attach a picture first." });

    let key;
    try {
      key = await DiagramPictures.storePicture(note.schoolId, note.id, req.file.buffer);
    } catch (error) {
      logger.warn("[LESSON_NOTE] Could not read an uploaded picture", { error: error.message });
      return res.status(400).json({ success: false, message: "That file could not be read as a picture. Try a JPEG or PNG." });
    }
    const links = await DiagramPictures.linksFor([key]);
    return res.status(201).json({ success: true, data: { imageKey: key, imageUrl: links[key] || null } });
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /api/teacher/lesson-notes/:id/diagram-images/draw
 * Body: { title?, whatToDraw?, labels? } — the diagram as it is on the teacher's screen.
 * The AI draws it. A picture costs a flat number of credits, held first and handed back in full if nothing is drawn.
 */
exports.drawDiagramImage = async (req, res, next) => {
  let reserved = 0;
  try {
    const note = await ownStructuredNote(req, res);
    if (!note) return undefined;

    const diagram = Structure.normalizeDiagram({ ...req.body, imageKey: "" });
    if (!diagram || (!diagram.title && !diagram.whatToDraw && !diagram.labels.length)) {
      return res.status(400).json({ success: false, message: "Describe the diagram first: give it a title and the parts to label." });
    }

    ({ reserved } = await AiCreditService.reserveCredits(req.schoolId, AiCreditService.CREDITS_PER_GENERATED_IMAGE));

    let key;
    try {
      const image = await DiagramPictures.drawPicture(diagram);
      key = await DiagramPictures.storePicture(note.schoolId, note.id, image.buffer);
    } catch (error) {
      await AiCreditService.refundCredits(req.schoolId, reserved).catch((refundError) =>
        logger.error("[LESSON_NOTE] Refund failed — school may be over-charged", { schoolId: req.schoolId, reserved, error: refundError.message })
      );
      reserved = 0;
      return res.status(502).json({ success: false, code: "DRAW_FAILED", message: error.message || "The diagram could not be drawn." });
    }

    const links = await DiagramPictures.linksFor([key]);
    return res.status(201).json({ success: true, data: { imageKey: key, imageUrl: links[key] || null, creditsCharged: reserved } });
  } catch (err) {
    // The credit check itself failing (no plan, not enough credits) carries its own status and words.
    if (err?.statusCode && !reserved) return res.status(err.statusCode).json({ success: false, message: err.message, code: "CREDITS" });
    return next(err);
  }
};

/**
 * GET /api/teacher/lesson-notes/:id/diagram-images/file?key=...
 * The picture's bytes, for the Word download, which has to carry the pictures inside the file. Only this note's own.
 */
exports.getDiagramImageFile = async (req, res, next) => {
  try {
    const note = await ownStructuredNote(req, res);
    if (!note) return undefined;
    const key = typeof req.query.key === "string" ? req.query.key : "";
    if (!key || key.includes("..") || !key.startsWith(Structure.diagramPrefix(note.schoolId, note.id))) {
      return res.status(404).json({ success: false, message: "Picture not found" });
    }
    const bytes = await r2.getObjectBuffer(key).catch(() => null);
    if (!bytes) return res.status(404).json({ success: false, message: "Picture not found" });
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "private, max-age=300");
    return res.status(200).send(bytes);
  } catch (err) {
    return next(err);
  }
};

/** GET /api/teacher/ai/credits — powers the meter before a teacher spends. */
exports.getAiCredits = async (req, res, next) => {
  try {
    const status = await getAiCreditsStatusForSchool(req.schoolId);
    return res.status(200).json({ success: true, data: status });
  } catch (err) {
    next(err);
  }
};
