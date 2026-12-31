"use strict";

const { sectionMarks, round2, TYPE_LABELS } = require("./examConfig");

/**
 * Checks a finished paper against the plan the teacher set, independently of how the paper was made.
 *
 * The generator already refuses what does not fit, but this looks at the paper itself (after it has been
 * rebuilt by the paper cleaner, which could drop or change something) and says what is wrong in plain words.
 * A paper that does not pass is never saved.
 *
 * @param {object} paper the cleaned paper
 * @param {{ spec: object[], summary: { totalMarks: number } }} checked the result of validateConfig
 * @returns {{ ok: boolean, problems: string[] }}
 */
function verifyPaper(paper, checked) {
  const problems = [];
  const sections = Array.isArray(paper?.sections) ? paper.sections : [];
  const wanted = checked.spec.map((s) => s.type);
  const got = sections.map((s) => s.type);

  if (JSON.stringify(wanted) !== JSON.stringify(got)) {
    const names = (list) => (list.length ? list.map((t) => TYPE_LABELS[t] ?? t).join(", ") : "none");
    problems.push(`The paper has these question types: ${names(got)}. You chose: ${names(wanted)}.`);
  }

  for (const spec of checked.spec) {
    const label = `${TYPE_LABELS[spec.type]} questions`;
    const section = sections.find((s) => s.type === spec.type);
    if (!section) continue;
    const questions = section.questions ?? [];

    if (questions.length !== spec.count) {
      problems.push(`${label}: you asked for ${spec.count} but the paper has ${questions.length}.`);
    }
    if ((section.answerCount ?? null) !== (spec.answerCount ?? null)) {
      problems.push(`${label}: the number of questions students answer does not match what you set.`);
    }

    spec.questions.forEach((planned, i) => {
      const q = questions[i];
      if (!q) return;
      const where = `${label}, question ${i + 1}`;
      if (round2(q.marks) !== round2(planned.marks)) problems.push(`${where}: it carries ${q.marks} marks but you set ${planned.marks}.`);

      if (spec.type === "objective") {
        const options = q.options ?? [];
        if (options.length !== spec.options) problems.push(`${where}: it has ${options.length} options but you asked for ${spec.options}.`);
        if (!options.some((o) => o.label === q.answer)) problems.push(`${where}: it has no single correct option.`);
      } else if (spec.type === "sub_objective") {
        if (!q.answer) problems.push(`${where}: it has no answer in the marking scheme.`);
        if (planned.format && q.format !== planned.format) problems.push(`${where}: it is not in the format you chose.`);
      } else if (planned.parts) {
        const parts = q.parts ?? [];
        if (parts.length !== planned.parts.length) {
          problems.push(`${where}: it has ${parts.length} parts but you asked for ${planned.parts.length}.`);
        } else {
          parts.forEach((p, k) => {
            const pw = `${where}, part (${p.label})`;
            if (round2(p.marks) !== round2(planned.parts[k].marks)) problems.push(`${pw}: it carries ${p.marks} marks but you set ${planned.parts[k].marks}.`);
            if (!p.answer) problems.push(`${pw}: it has no answer in the marking scheme.`);
            const points = round2((p.markingPoints ?? []).reduce((n, m) => n + m.marks, 0));
            if (points !== round2(p.marks)) problems.push(`${pw}: its marking points add up to ${points}, not ${p.marks}.`);
          });
        }
      } else {
        if (!q.answer) problems.push(`${where}: it has no answer in the marking scheme.`);
        const points = round2((q.markingPoints ?? []).reduce((n, m) => n + m.marks, 0));
        if (points !== round2(q.marks)) problems.push(`${where}: its marking points add up to ${points}, not ${q.marks}.`);
      }
    });
  }

  const total = round2(sections.reduce((n, s) => n + sectionMarks(s.questions ?? [], s.answerCount ?? null), 0));
  if (total !== round2(checked.summary.totalMarks) || round2(paper?.totalMarks ?? NaN) !== round2(checked.summary.totalMarks)) {
    problems.push(`The total marks are ${paper?.totalMarks} but your questions add up to ${checked.summary.totalMarks}.`);
  }

  return { ok: problems.length === 0, problems };
}

module.exports = { verifyPaper };
