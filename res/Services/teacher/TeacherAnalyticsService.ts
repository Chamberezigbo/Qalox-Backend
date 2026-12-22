// src/services/teacher/TeacherAnalyticsService.ts
import prisma from "../../util/prisma";

/** A subject score below this is a fail. Sent with the overview so the screen can say so. */
export const PASS_MARK = 40;

export const NOT_ASSIGNED = "You are not assigned to this class";
export const NOT_YOUR_SUBJECT = "You do not teach this subject in this class";

/** What every figure is worked out for: one teacher, one class, and optionally one subject. */
export type AnalyticsScope = { staffId: number; classId: number; subjectId?: number };

type Publication = {
    subjectId: number;
    academicSessionId: number;
    termId: number | null;
    academicSession: { name: string; createdAt: Date };
    term: { name: string; createdAt: Date } | null;
    rows: { studentId: number; total: number; grade: string | null }[];
};

type Score = { total: number; grade: string | null };

/** One subject the teacher teaches in the class, as it stands in its latest published term. */
type SubjectStanding = {
    subjectId: number;
    subject: string;
    /** "First Term, 2025/2026". Null when nothing has been published for the subject yet. */
    period: string | null;
    /** studentId -> score in the latest published term. One entry is one student. */
    scores: Map<number, Score>;
    /** studentId -> total in the term before that, for the trend arrow. */
    previous: Map<number, number>;
};

type StudentInfo = { name: string; className: string };

const round1 = (value: number) => Math.round(value * 10) / 10;
const mean = (values: number[]) => (values.length > 0 ? values.reduce((sum, v) => sum + v, 0) / values.length : 0);
const time = (date?: Date | null) => (date ? new Date(date).getTime() : 0);

/**
 * Newest term first. Sessions and terms are put in the order they were created, with the id
 * breaking a tie: the same rule the report card uses (util/reportCardContext orderTerms).
 * Not publishedAt: re-publishing an old term to fix a score would make it look like the newest.
 */
function newestFirst(a: Publication, b: Publication) {
    return (
        time(b.academicSession?.createdAt) - time(a.academicSession?.createdAt) ||
        b.academicSessionId - a.academicSessionId ||
        time(b.term?.createdAt) - time(a.term?.createdAt) ||
        (b.termId ?? 0) - (a.termId ?? 0)
    );
}

const periodLabel = (p: Publication) => (p.term ? `${p.term.name}, ${p.academicSession.name}` : p.academicSession.name);

export class TeacherAnalyticsService {
    /**
     * Everything the four endpoints need, read once.
     *
     * A teacher sees the subjects they teach in the class and nothing else: another teacher's
     * subject is not theirs to analyse. Each subject is read at its LATEST published term, so a
     * student is counted once per subject. (Adding every term together counted the same student
     * once per term, and mixed last year's class with this year's.)
     */
    private async load({ staffId, classId, subjectId }: AnalyticsScope) {
        const assignments = await prisma.teacherAssignment.findMany({
            where: { staffId, classId },
            select: { subject: { select: { id: true, name: true } } },
        });
        if (assignments.length === 0) throw new Error(NOT_ASSIGNED);

        // An assignment can name a class without a subject, and the same pair can repeat across
        // campuses: keep each real subject once.
        const mine = new Map<number, string>();
        for (const { subject } of assignments) {
            if (subject) mine.set(subject.id, subject.name);
        }

        if (subjectId !== undefined && !mine.has(subjectId)) throw new Error(NOT_YOUR_SUBJECT);
        const subjectIds = subjectId !== undefined ? [subjectId] : [...mine.keys()];

        const students = new Map<number, StudentInfo>();
        if (subjectIds.length === 0) return { subjects: [] as SubjectStanding[], students };

        const [publications, classStudents] = await Promise.all([
            prisma.publishedResult.findMany({
                where: { classId, subjectId: { in: subjectIds } },
                select: {
                    subjectId: true,
                    academicSessionId: true,
                    termId: true,
                    academicSession: { select: { name: true, createdAt: true } },
                    term: { select: { name: true, createdAt: true } },
                    rows: { select: { studentId: true, total: true, grade: true } },
                },
            }) as Promise<Publication[]>,
            // Only students who are in the class today. Someone who has moved up, left or
            // graduated still has old rows here, but is no longer this teacher's to follow up.
            prisma.student.findMany({
                where: { classId, status: "active" },
                select: { id: true, name: true, surname: true, class: { select: { name: true, customName: true } } },
            }),
        ]);

        for (const s of classStudents) {
            students.set(s.id, { name: `${s.name} ${s.surname}`.trim(), className: s.class.customName ?? s.class.name });
        }

        const bySubject = new Map<number, Publication[]>();
        for (const publication of publications) {
            const list = bySubject.get(publication.subjectId) ?? [];
            list.push(publication);
            bySubject.set(publication.subjectId, list);
        }

        const subjects: SubjectStanding[] = subjectIds.map((id) => {
            const [latest, before] = (bySubject.get(id) ?? []).sort(newestFirst);

            const scores = new Map<number, Score>();
            for (const row of latest?.rows ?? []) {
                if (students.has(row.studentId)) scores.set(row.studentId, { total: row.total, grade: row.grade });
            }

            const previous = new Map<number, number>();
            for (const row of before?.rows ?? []) previous.set(row.studentId, row.total);

            return { subjectId: id, subject: mine.get(id) as string, period: latest ? periodLabel(latest) : null, scores, previous };
        });
        subjects.sort((a, b) => a.subject.localeCompare(b.subject));

        return { subjects, students };
    }

    /** Every student with a result, best first, with their place in the class. */
    private rank(subjects: SubjectStanding[], students: Map<number, StudentInfo>) {
        const byStudent = new Map<number, { subject: string; total: number; grade: string | null; before?: number }[]>();
        for (const s of subjects) {
            for (const [studentId, score] of s.scores) {
                const list = byStudent.get(studentId) ?? [];
                list.push({ subject: s.subject, total: score.total, grade: score.grade, before: s.previous.get(studentId) });
                byStudent.set(studentId, list);
            }
        }

        const summaries = [...byStudent.entries()].map(([id, results]) => {
            const failed = results.filter((r) => r.total < PASS_MARK);

            // Trend: this term against the term before, on the subjects that have both. With no
            // earlier term there is nothing to compare, so it is null rather than "stable".
            const compared = results.filter((r) => r.before !== undefined);
            let trend: "up" | "down" | "stable" | null = null;
            if (compared.length > 0) {
                const change = mean(compared.map((r) => r.total)) - mean(compared.map((r) => r.before as number));
                trend = change > 0.5 ? "up" : change < -0.5 ? "down" : "stable";
            }

            const student = students.get(id) as StudentInfo;
            return {
                id,
                name: student.name,
                class: student.className,
                average: mean(results.map((r) => r.total)),
                totalSubjects: results.length,
                passedSubjects: results.length - failed.length,
                failedSubjects: failed.map((r) => r.subject),
                // A grade only means something for one subject; an average has none.
                grade: results.length === 1 ? results[0].grade : null,
                trend,
            };
        });

        // A tie goes by name, so the order is the same on every load.
        summaries.sort((a, b) => b.average - a.average || a.name.localeCompare(b.name));

        return summaries.map(({ average, ...rest }, index) => ({ ...rest, averageScore: round1(average), rank: index + 1 }));
    }

    async getOverview(input: AnalyticsScope) {
        const { subjects } = await this.load(input);

        const studentIds = new Set<number>();
        const failingIds = new Set<number>();
        const totals: number[] = [];
        for (const s of subjects) {
            for (const [studentId, score] of s.scores) {
                studentIds.add(studentId);
                totals.push(score.total);
                if (score.total < PASS_MARK) failingIds.add(studentId);
            }
        }

        const passedResults = totals.filter((t) => t >= PASS_MARK).length;
        const passRate = totals.length > 0 ? (passedResults / totals.length) * 100 : 0;

        return {
            totalStudents: studentIds.size,
            averageClassScore: round1(mean(totals)),
            passRate: round1(passRate),
            // With no result there is no rate at all: 100 - 0 would claim that everyone failed.
            failRate: totals.length > 0 ? round1(100 - passRate) : 0,
            // One result is one student in one subject.
            totalResults: totals.length,
            passedResults,
            /** Students below the pass mark in at least one of the subjects. */
            failingStudents: failingIds.size,
            passMark: PASS_MARK,
            subjectCount: subjects.length,
            subjectsWithResults: subjects.filter((s) => s.scores.size > 0).length,
            /** The term(s) the figures come from. Usually one; more when subjects are a term apart. */
            periods: [...new Set(subjects.map((s) => s.period).filter((p): p is string => p !== null))],
        };
    }

    async getBestStudents(input: AnalyticsScope & { limit?: number }) {
        const { subjects, students } = await this.load(input);
        return this.rank(subjects, students).slice(0, input.limit ?? 5);
    }

    /**
     * Students below the pass mark in at least one of the subjects, weakest first. Not simply the
     * bottom five: in a class where everyone passed, nobody is at risk and the list is empty.
     */
    async getWeakStudents(input: AnalyticsScope & { limit?: number }) {
        const { subjects, students } = await this.load(input);
        return this.rank(subjects, students)
            .filter((s) => s.failedSubjects.length > 0)
            .reverse()
            .slice(0, input.limit ?? 5);
    }

    /** One row per subject. A subject with no published result comes back with zero students. */
    async getSubjectFailureRates(input: AnalyticsScope) {
        const { subjects, students } = await this.load(input);

        return subjects.map((s) => {
            const failing = [...s.scores.entries()]
                .filter(([, score]) => score.total < PASS_MARK)
                .map(([id, score]) => ({ id, name: (students.get(id) as StudentInfo).name, score: score.total }))
                .sort((a, b) => a.score - b.score);

            return {
                subjectId: s.subjectId,
                subject: s.subject,
                period: s.period,
                totalStudents: s.scores.size,
                failedStudents: failing.length,
                failureRate: s.scores.size > 0 ? round1((failing.length / s.scores.size) * 100) : 0,
                failing,
            };
        });
    }
}
