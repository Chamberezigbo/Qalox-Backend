"use strict";

const { openDocument, collect } = require("./reportCardPdf");
const { sectionMarks, round2, TYPE_LABELS } = require("./examConfig");

/**
 * The marking scheme: a separate document for the teacher, drawn from the same paper JSON as the paper itself.
 * For every question it says the answer, the marks, how the marks are earned and what else may be accepted.
 * A question the teacher edited without touching its answer is marked "check", because its scheme may no
 * longer fit.
 */

const marksWord = (n) => `${round2(n)} mark${round2(n) === 1 ? "" : "s"}`;
const shortText = (text, max = 150) => (text.length > max ? `${text.slice(0, max).trimEnd()}...` : text);

/**
 * The scheme as plain data: one entry per section, one per question. The PDF and the Word file both read this.
 * @param {object} paper the cleaned paper
 */
function buildMarkingSchemeData(paper) {
  let number = 0;
  const sections = (paper.sections ?? [])
    .filter((s) => (s.questions ?? []).length > 0)
    .map((section) => {
      const items = section.questions.map((q) => {
        number += 1;
        const base = { number, marks: q.marks, text: shortText(q.text ?? ""), check: q.needsSchemeReview === true };
        if (section.type === "objective") {
          const correct = (q.options ?? []).find((o) => o.label === q.answer);
          return { ...base, kind: "objective", answer: q.answer || "", answerText: correct?.text ?? "" };
        }
        if (section.type === "sub_objective") {
          return { ...base, kind: "sub_objective", format: q.format ?? null, answer: q.answer || "", alternatives: q.alternatives ?? [] };
        }
        if (q.parts?.length) {
          return {
            ...base,
            kind: "parts",
            parts: q.parts.map((p) => ({ label: p.label, text: shortText(p.text, 110), marks: p.marks, answer: p.answer || "", points: p.markingPoints ?? [] })),
          };
        }
        return { ...base, kind: "theory", answer: q.answer || "", points: q.markingPoints ?? [], alternatives: q.alternatives ?? [] };
      });
      return {
        type: section.type,
        title: section.title,
        answerCount: section.answerCount ?? null,
        marks: sectionMarks(section.questions, section.answerCount ?? null),
        items,
      };
    });
  return { sections };
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

const INK = "#111827";
const MUTED = "#6b7280";
const AMBER = "#b45309";
const MARGIN = 48;

const FORMAT_NAMES = {
  fill_gap: "Fill in the gap", short_answer: "Short answer", true_false: "True or false", matching: "Matching",
  completion: "Completion", identification: "Identification", one_word: "One word",
};

/** @param {object} paper @param {{ school: { name: string | null }, className: string, subjectName: string, termName?: string | null }} ctx */
async function buildMarkingSchemePdf(paper, ctx) {
  const data = buildMarkingSchemeData(paper);
  const doc = openDocument({ margin: MARGIN });
  const done = collect(doc);
  doc.addPage();
  const width = doc.page.width - MARGIN * 2;
  const bottom = () => doc.page.height - MARGIN;
  const room = (needed) => { if (doc.y + needed > bottom()) doc.addPage(); };

  doc.y = MARGIN;
  doc.font("Bold").fontSize(15).fillColor(INK).text(ctx.school?.name || "", MARGIN, MARGIN, { width, align: "center" });
  doc.font("Bold").fontSize(13).fillColor(INK).text("MARKING SCHEME", MARGIN, doc.y + 2, { width, align: "center" });
  doc.font("Bold").fontSize(11).fillColor(INK).text(paper.title || "Exam paper", MARGIN, doc.y, { width, align: "center" });
  doc.font("Body").fontSize(10).fillColor(MUTED).text([ctx.subjectName, ctx.className, ctx.termName].filter(Boolean).join("  ·  "), { width, align: "center" });
  doc.moveDown(0.4);
  doc.font("Body").fontSize(10).fillColor(INK).text(`Total marks: ${paper.totalMarks}      TEACHER'S COPY: do not give to students`, MARGIN, doc.y, { width, align: "center" });
  doc.moveDown(0.8);

  for (const section of data.sections) {
    room(60);
    doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + width, doc.y).strokeColor(INK).lineWidth(0.8).stroke();
    doc.moveDown(0.4);
    doc.font("Bold").fontSize(11.5).fillColor(INK).text(`${section.title}  (${marksWord(section.marks)}${section.answerCount ? `, any ${section.answerCount} question${section.answerCount === 1 ? "" : "s"}` : ""})`, MARGIN, doc.y, { width });
    doc.moveDown(0.4);

    if (section.type === "objective") {
      // An answer key in rows: "1. B   2. D ..." five to a row.
      const perRow = 5;
      for (let i = 0; i < section.items.length; i += perRow) {
        room(18);
        const row = section.items.slice(i, i + perRow);
        const y = doc.y;
        row.forEach((item, k) => {
          doc.font("Bold").fontSize(10.5).fillColor(item.check ? AMBER : INK).text(`${item.number}.  ${item.answer}${item.check ? " (check)" : ""}`, MARGIN + (k * width) / perRow, y, { width: width / perRow, lineBreak: false });
        });
        doc.y = y + 17;
      }
      const marks = [...new Set(section.items.map((i) => i.marks))];
      doc.font("Italic").fontSize(9.5).fillColor(MUTED).text(marks.length === 1 ? `${marksWord(marks[0])} for each correct answer.` : "Marks as shown on the paper.", MARGIN, doc.y + 2, { width });
      doc.moveDown(0.7);
      continue;
    }

    for (const item of section.items) {
      room(48);
      const head = `${item.number}.  ${item.text}`;
      doc.font("Bold").fontSize(10).fillColor(INK).text(`${head}   [${marksWord(item.marks)}]`, MARGIN, doc.y, { width });
      if (item.check) doc.font("Italic").fontSize(9).fillColor(AMBER).text("Check: this question was edited, so its marking scheme may need updating.", MARGIN + 14, doc.y, { width: width - 14 });

      const line = (label, value, indent = 14) => {
        room(14);
        doc.font("Body").fontSize(10).fillColor(INK).text(`${label}${value}`, MARGIN + indent, doc.y, { width: width - indent });
      };
      const points = (list, indent = 28) => {
        for (const p of list) {
          room(13);
          doc.font("Body").fontSize(9.5).fillColor(MUTED).text(`•  ${p.point}  (${marksWord(p.marks)})`, MARGIN + indent, doc.y, { width: width - indent });
        }
      };

      if (item.kind === "sub_objective") {
        if (item.format) doc.font("Italic").fontSize(9).fillColor(MUTED).text(FORMAT_NAMES[item.format] ?? "", MARGIN + 14, doc.y, { width });
        line("Answer: ", item.answer);
        if (item.alternatives.length) line("Also accept: ", item.alternatives.join("; "));
      } else if (item.kind === "parts") {
        for (const p of item.parts) {
          room(30);
          doc.font("Bold").fontSize(10).fillColor(INK).text(`(${p.label}) ${p.text}  [${marksWord(p.marks)}]`, MARGIN + 14, doc.y, { width: width - 14 });
          line("Answer: ", p.answer, 28);
          points(p.points);
        }
      } else {
        line("Answer: ", item.answer);
        points(item.points);
        if (item.alternatives?.length) line("Also accept: ", item.alternatives.join("; "));
      }
      doc.moveDown(0.6);
    }
    doc.moveDown(0.3);
  }

  doc.font("Bold").fontSize(10).fillColor(MUTED).text("END OF MARKING SCHEME", MARGIN, doc.y, { width, align: "center" });

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i += 1) {
    doc.switchToPage(range.start + i);
    const margins = doc.page.margins;
    const saved = margins.bottom;
    margins.bottom = 0;
    doc.font("Body").fontSize(8.5).fillColor(MUTED).text(`Page ${i + 1} of ${range.count}`, MARGIN, doc.page.height - MARGIN + 14, { width, align: "center", lineBreak: false });
    margins.bottom = saved;
  }
  doc.end();
  return done;
}

// ---------------------------------------------------------------------------
// Word
// ---------------------------------------------------------------------------

async function buildMarkingSchemeDocx(paper, ctx) {
  const { Document, Packer, Paragraph, TextRun, AlignmentType, Footer, PageNumber } = require("docx");
  const data = buildMarkingSchemeData(paper);
  const FONT = "Calibri";
  const run = (text, o = {}) => new TextRun({ text, font: FONT, size: 21, color: "111827", ...o });
  const para = (children, o = {}) => new Paragraph({ spacing: { after: 40 }, ...o, children });

  const children = [
    para([run(ctx.school?.name || "", { bold: true, size: 30 })], { alignment: AlignmentType.CENTER }),
    para([run("MARKING SCHEME", { bold: true, size: 26 })], { alignment: AlignmentType.CENTER }),
    para([run(paper.title || "Exam paper", { bold: true, size: 24 })], { alignment: AlignmentType.CENTER }),
    para([run([ctx.subjectName, ctx.className, ctx.termName].filter(Boolean).join("  ·  "), { color: "6B7280" })], { alignment: AlignmentType.CENTER }),
    para([run(`Total marks: ${paper.totalMarks}        TEACHER'S COPY: do not give to students`)], { alignment: AlignmentType.CENTER, spacing: { before: 100, after: 200 } }),
  ];

  for (const section of data.sections) {
    children.push(para([run(`${section.title}  (${marksWord(section.marks)}${section.answerCount ? `, any ${section.answerCount} question${section.answerCount === 1 ? "" : "s"}` : ""})`, { bold: true, size: 24 })], { keepNext: true, spacing: { before: 240, after: 100 } }));

    if (section.type === "objective") {
      const rows = [];
      for (let i = 0; i < section.items.length; i += 5) {
        rows.push(section.items.slice(i, i + 5).map((it) => `${it.number}. ${it.answer}${it.check ? " (check)" : ""}`).join("        "));
      }
      rows.forEach((r) => children.push(para([run(r, { bold: true })])));
      const marks = [...new Set(section.items.map((i) => i.marks))];
      children.push(para([run(marks.length === 1 ? `${marksWord(marks[0])} for each correct answer.` : "Marks as shown on the paper.", { italics: true, color: "6B7280" })]));
      continue;
    }

    for (const item of section.items) {
      children.push(para([run(`${item.number}.  ${item.text}   [${marksWord(item.marks)}]`, { bold: true })], { keepNext: true, spacing: { before: 120, after: 30 } }));
      if (item.check) children.push(para([run("Check: this question was edited, so its marking scheme may need updating.", { italics: true, color: "B45309" })], { indent: { left: 280 } }));
      const pointLines = (list, left) => list.forEach((p) => children.push(para([run(`•  ${p.point}  (${marksWord(p.marks)})`, { color: "4B5563", size: 19 })], { indent: { left } })));
      if (item.kind === "sub_objective") {
        children.push(para([run(`Answer: ${item.answer}`)], { indent: { left: 280 } }));
        if (item.alternatives.length) children.push(para([run(`Also accept: ${item.alternatives.join("; ")}`)], { indent: { left: 280 } }));
      } else if (item.kind === "parts") {
        for (const p of item.parts) {
          children.push(para([run(`(${p.label}) ${p.text}  [${marksWord(p.marks)}]`, { bold: true })], { indent: { left: 280 } }));
          children.push(para([run(`Answer: ${p.answer}`)], { indent: { left: 560 } }));
          pointLines(p.points, 560);
        }
      } else {
        children.push(para([run(`Answer: ${item.answer}`)], { indent: { left: 280 } }));
        pointLines(item.points, 560);
        if (item.alternatives?.length) children.push(para([run(`Also accept: ${item.alternatives.join("; ")}`)], { indent: { left: 280 } }));
      }
    }
  }
  children.push(para([run("END OF MARKING SCHEME", { bold: true, color: "6B7280" })], { alignment: AlignmentType.CENTER, spacing: { before: 240 } }));

  const doc = new Document({
    creator: ctx.school?.name || "Qalox",
    title: `${paper.title || "Exam paper"} - marking scheme`,
    styles: { default: { document: { run: { font: FONT, size: 21 } } } },
    sections: [{
      properties: { page: { margin: { top: 1000, bottom: 1000, left: 1000, right: 1000 } } },
      footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: ["Page ", PageNumber.CURRENT, " of ", PageNumber.TOTAL_PAGES], font: FONT, size: 17, color: "6B7280" })] })] }) },
      children,
    }],
  });
  return Packer.toBuffer(doc);
}

module.exports = { buildMarkingSchemeData, buildMarkingSchemePdf, buildMarkingSchemeDocx, TYPE_LABELS };
