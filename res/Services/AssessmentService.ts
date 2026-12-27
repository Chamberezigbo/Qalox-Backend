import prisma from "../util/prisma";
const { schoolMediaUrl } = require("../controller/public/publicController");
const { getEnrolledClassId } = require("../util/enrolledClass");
const { resolveBranding, effectiveCampusId } = require("../util/campusBranding");
const { automaticRemark, effectiveRemark } = require("../util/remarkRules");
const PushService = require("./PushService");
const {
    resumptionDateFor,
    loadSessionSummary,
    classmateIdsForSession,
    loadSchoolContact,
    orderTerms
} = require("../util/reportCardContext");

// A parent is told "results published" once per child per this long (a class is published subject by subject).
const RESULT_ALERT_WINDOW_MS = 10 * 60 * 1000;

async function subjectIdsWithRecordedResults({
    classId,
    subjectIds,
    studentIds,
    academicSessionId,
    termId
}: {
    classId: number;
    subjectIds: number[];
    studentIds: number[];
    academicSessionId: number;
    termId?: number;
}) {
    if (subjectIds.length === 0 || studentIds.length === 0) return new Set<number>();

    const resultWhere = {
        studentId: { in: studentIds },
        academicSessionId,
        ...(termId ? { termId } : {})
    };
    const [cas, exams] = await Promise.all([
        prisma.continuousAssessment.findMany({
            where: { classId, subjectId: { in: subjectIds } },
            select: {
                subjectId: true,
                caResults: { where: resultWhere, select: { id: true }, take: 1 }
            }
        }),
        prisma.exam.findMany({
            where: { classId, subjectId: { in: subjectIds } },
            select: {
                subjectId: true,
                examResults: { where: resultWhere, select: { id: true }, take: 1 }
            }
        })
    ]);

    return new Set<number>([
        ...cas.flatMap((ca) => typeof ca.subjectId === "number" && ca.caResults.length > 0 ? [ca.subjectId] : []),
        ...exams.flatMap((exam) => typeof exam.subjectId === "number" && exam.examResults.length > 0 ? [exam.subjectId] : [])
    ]);
}

export class AssessmentService {

    async createCATemplate(data: {
        schoolId: number;
        classId?: number;
        /** A campus's default template (used by its classes with no template of their own); null/absent with no classId = school-wide. */
        campusId?: number | null;
        templates: { name: string; maxScore: number; isExam: boolean }[];
    }) {
        const { schoolId, classId, templates } = data;
        // A class template belongs to the class; otherwise it is a campus or school-wide default.
        const tplCampusId = classId ? null : (data.campusId ?? null);
        if (tplCampusId != null) {
            const campus = await prisma.campus.findFirst({ where: { id: tplCampusId, schoolId }, select: { id: true } });
            if (!campus) throw new Error("Campus not found or does not belong to your school");
        }

        // 1. Verify school exists
        const school = await prisma.school.findUnique({
            where: { id: schoolId },
            select: { id: true }
        });

        if (!school) throw new Error("School not found");

        // 2. If classId provided, verify class belongs to this school
        if (classId) {
            const classRecord = await prisma.class.findFirst({
                where: { id: classId, schoolId },
                select: { id: true }
            });

            if (!classRecord) throw new Error("Class not found or does not belong to your school");
        }

        // 3. Validate that both CA and Exam templates are provided
        const hasCATemplates = templates.some((t) => !t.isExam);
        const hasExamTemplates = templates.some((t) => t.isExam);

        if (!hasCATemplates || !hasExamTemplates) {
            throw new Error(
                "Templates must include both CA templates (isExam: false) and Exam templates (isExam: true). " +
                `Received: ${hasCATemplates ? "CA templates ✓" : "No CA templates ✗"}, ${hasExamTemplates ? "Exam templates ✓" : "No Exam templates ✗"}`
            );
        }

        // 4. Get existing templates to compare changes
        const oldTemplates = await prisma.cATemplate.findMany({
            where: {
                schoolId,
                classId: classId ?? null,
                campusId: tplCampusId
            }
        });

        // 5. Run in transaction for data consistency
        return prisma.$transaction(async (tx) => {
            // Delete existing templates for this school+class combo before replacing
            await tx.cATemplate.deleteMany({
                where: {
                    schoolId,
                    classId: classId ?? null,
                    campusId: tplCampusId
                }
            });

            // Create all new templates
            await tx.cATemplate.createMany({
                data: templates.map((t) => ({
                    schoolId,
                    classId: classId ?? null,
                    campusId: tplCampusId,
                    name: t.name,
                    maxScore: t.maxScore,
                    isExam: t.isExam
                }))
            });

            // A class template changes that class only, a campus template that campus's classes;
            // only a school-wide template reaches every class of the school.
            const classesAffected = classId
                ? { schoolId, id: classId }
                : tplCampusId != null
                    ? { schoolId, campusId: tplCampusId }
                    : { schoolId };

            // Update existing CAs and Exams that match template names
            // This ensures when templates change, all created assessments update
            for (const newTemplate of templates) {
                const oldTemplate = oldTemplates.find((t) => t.name === newTemplate.name && t.isExam === newTemplate.isExam);

                // If maxScore changed, update all matching assessments in the school
                if (oldTemplate && oldTemplate.maxScore !== newTemplate.maxScore) {
                    if (newTemplate.isExam) {
                        // Update all exams with this name in this school
                        await tx.exam.updateMany({
                            where: {
                                name: newTemplate.name,
                                class: classesAffected
                            },
                            data: { maxScore: newTemplate.maxScore }
                        });
                    } else {
                        // Update all CAs with this name in this school
                        await tx.continuousAssessment.updateMany({
                            where: {
                                name: newTemplate.name,
                                class: classesAffected
                            },
                            data: { maxScore: newTemplate.maxScore }
                        });
                    }
                }
            }

            // Return what was saved
            const saved = await tx.cATemplate.findMany({
                where: { schoolId, classId: classId ?? null, campusId: tplCampusId },
                select: { id: true, name: true, maxScore: true, isExam: true, classId: true }
            });

            return saved;
        });
    }

    async getCATemplates(schoolId: number, classId?: number, opts: { campusId?: number | null; includeSchoolWide?: boolean } = {}) {
        const { campusId = null, includeSchoolWide = true } = opts;
        // School-wide template (no class, no campus). A campus sub-admin does not get it.
        const schoolWide = includeSchoolWide
            ? await prisma.cATemplate.findMany({
                where: { schoolId, classId: null, campusId: null },
                select: { id: true, name: true, maxScore: true, isExam: true }
            })
            : [];

        // A campus's own default template
        const campusTemplates = campusId != null
            ? await prisma.cATemplate.findMany({
                where: { schoolId, classId: null, campusId },
                select: { id: true, name: true, maxScore: true, isExam: true }
            })
            : [];

        // Class-specific template only if classId was provided

        let classSpecific: {
            classId: number;
            className: string;
            templates: { name: string; id: number; maxScore: number; isExam: boolean }[];
        } | null = null;


        if (classId) {
            const classRecord = await prisma.class.findFirst({
                where: { id: classId, schoolId },
                select: { id: true, name: true }
            });
            if (!classRecord) throw new Error("Class not found or does not belong to your school");

            const templates = await prisma.cATemplate.findMany({
                where: { schoolId, classId },
                select: { id: true, name: true, maxScore: true, isExam: true }
            });

            classSpecific = {
                classId,
                className: classRecord.name,
                templates  // empty array means class uses school-wide
            };
        }

        return { schoolWide, campus: campusTemplates, classSpecific };
    }


    async assignSubjectsToClass(data: {
        classId: number;
        subjectIds: number[];
        schoolId: number;
        adminId: number;
    }) {
        const { classId, subjectIds, schoolId, adminId } = data;

        // 1. Verify class belongs to this school
        const classRecord = await prisma.class.findFirst({
            where: { id: classId, schoolId },
            select: { id: true }
        });

        if (!classRecord) throw new Error("Class not found or does not belong to your school");

        // 2. Verify all subjects belong to this school
        const subjects = await prisma.subject.findMany({
            where: { id: { in: subjectIds }, schoolId },
            select: { id: true }
        });

        if (subjects.length !== subjectIds.length) {
            throw new Error("One or more subjects not found or do not belong to your school");
        }

        // 3. Find which subjects are already assigned to this class — skip them
        const existing = await prisma.classSubject.findMany({
            where: { classId, subjectId: { in: subjectIds } },
            select: { subjectId: true }
        });

        const alreadyAssigned = new Set(existing.map((e) => e.subjectId));
        const newSubjectIds = subjectIds.filter((id) => !alreadyAssigned.has(id));

        if (newSubjectIds.length === 0) {
            return { assigned: 0, skipped: subjectIds.length, casCreated: 0, examsCreated: 0 };
        }

        // 4. Find the CA template — class-specific first, fall back to school-wide
        let templates = await prisma.cATemplate.findMany({
            where: { schoolId, classId }  // class-specific
        });

        // Then the class's campus template, then the school-wide one.
        if (templates.length === 0) {
            const cls = await prisma.class.findFirst({ where: { id: classId, schoolId }, select: { campusId: true } });
            if (cls?.campusId != null) {
                templates = await prisma.cATemplate.findMany({
                    where: { schoolId, classId: null, campusId: cls.campusId }
                });
            }
        }

        if (templates.length === 0) {
            templates = await prisma.cATemplate.findMany({
                where: { schoolId, classId: null, campusId: null }  // school-wide fallback
            });
        }

        if (templates.length === 0) {
            throw new Error(
                "No templates found. Please define CA and Exam templates for this school before assigning subjects."
            );
        }

        // 5. Separate CAs from Exams and validate both exist
        const caTemplates = templates.filter((t) => !t.isExam);
        const examTemplates = templates.filter((t) => t.isExam);

        if (caTemplates.length === 0 || examTemplates.length === 0) {
            throw new Error(
                `Templates incomplete. Both CA and Exam templates are required before assigning subjects. ` +
                `Found: ${caTemplates.length} CA template(s), ${examTemplates.length} exam template(s). ` +
                `Please create complete templates with both CAs and Exams.`
            );
        }

        // 6. Run everything in a transaction — all or nothing
        return prisma.$transaction(async (tx) => {
            let totalCAs = 0;
            let totalExams = 0;

            for (const subjectId of newSubjectIds) {

                // Create ClassSubject link
                await tx.classSubject.create({
                    data: { classId, subjectId }
                });

                // Auto-generate CAs for this subject using template
                if (caTemplates.length > 0) {
                    await tx.continuousAssessment.createMany({
                        data: caTemplates.map((t) => ({
                            classId,
                            subjectId,
                            name: t.name,
                            maxScore: t.maxScore,
                            createdByAdminId: adminId
                        }))
                    });
                    totalCAs += caTemplates.length;
                }

                // Auto-generate Exams for this subject using template
                if (examTemplates.length > 0) {
                    await tx.exam.createMany({
                        data: examTemplates.map((t) => ({
                            classId,
                            subjectId,
                            name: t.name,
                            maxScore: t.maxScore,
                            createdByAdminId: adminId
                        }))
                    });
                    totalExams += examTemplates.length;
                }
            }

            return {
                assigned: newSubjectIds.length,
                skipped: alreadyAssigned.size,
                casCreated: totalCAs,
                examsCreated: totalExams
            };
        });
    }

    async getClassSubjects(classId: number, schoolId: number) {

        // Verify class belongs to this school
        const classRecord = await prisma.class.findFirst({
            where: { id: classId, schoolId },
            select: { id: true, name: true }
        });

        if (!classRecord) throw new Error("Class not found or does not belong to your school");

        // Fetch all subjects linked to this class
        const classSubjects = await prisma.classSubject.findMany({
            where: { classId },
            select: {
                id: true,
                subject: {
                    select: { id: true, name: true, code: true }
                }
            }
        });

        return {
            classId,
            className: classRecord.name,
            subjects: classSubjects.map((cs) => cs.subject)
        };
    }

    async deleteSubjectFromClass(classId: number, subjectId: number, schoolId: number) {
        // 1. Verify class belongs to this school
        const classRecord = await prisma.class.findFirst({
            where: { id: classId, schoolId },
            select: { id: true }
        });

        if (!classRecord) throw new Error("Class not found or does not belong to your school");

        // 2. Verify subject exists and belongs to this school
        const subject = await prisma.subject.findFirst({
            where: { id: subjectId, schoolId },
            select: { id: true }
        });

        if (!subject) throw new Error("Subject not found or does not belong to your school");

        // 3. Run in transaction to cascade delete
        return prisma.$transaction(async (tx) => {
            // Delete CA Results for this class+subject
            const casToDelete = await tx.continuousAssessment.findMany({
                where: { classId, subjectId },
                select: { id: true }
            });

            const caIds = casToDelete.map((ca) => ca.id);
            if (caIds.length > 0) {
                await tx.cAResult.deleteMany({
                    where: { caId: { in: caIds } }
                });
            }

            // Delete Exam Results for this class+subject
            const examsToDelete = await tx.exam.findMany({
                where: { classId, subjectId },
                select: { id: true }
            });

            const examIds = examsToDelete.map((exam) => exam.id);
            if (examIds.length > 0) {
                await tx.examResult.deleteMany({
                    where: { examId: { in: examIds } }
                });
            }

            // Delete CAs
            const casDeleted = await tx.continuousAssessment.deleteMany({
                where: { classId, subjectId }
            });

            // Delete Exams
            const examsDeleted = await tx.exam.deleteMany({
                where: { classId, subjectId }
            });

            // Delete ClassSubject link
            await tx.classSubject.deleteMany({
                where: { classId, subjectId }
            });

            return {
                success: true,
                deleted: {
                    caResults: caIds.length,
                    cas: casDeleted.count,
                    examResults: examIds.length,
                    exams: examsDeleted.count
                }
            };
        });
    }

    /**
     * The term a result computation should use when the caller named none.
     *
     * Every result query used to filter by term only when one was passed and
     * otherwise summed all of the session's terms. That was invisible while a
     * school had a single term, but from Second Term on it would add First Term
     * scores into a Second Term broadsheet, snapshot or report card. So a term
     * is always resolved: the one asked for (checked against this school and
     * session), else the session's active term, else its latest one.
     *
     * A session with no terms at all resolves to undefined and stays
     * unfiltered, which is what results recorded before terms existed need.
     */
    private async resolveTermForSession(
        schoolId: number,
        academicSessionId: number,
        termId?: number | null
    ): Promise<number | undefined> {
        if (termId) {
            const term = await prisma.academicTerm.findFirst({
                where: { id: termId, schoolId, sessionId: academicSessionId },
                select: { id: true }
            });
            if (!term) throw new Error("Term not found for this session");
            return term.id;
        }

        const active = await prisma.academicTerm.findFirst({
            where: { schoolId, sessionId: academicSessionId, isActive: true },
            select: { id: true }
        });
        if (active) return active.id;

        const latest = await prisma.academicTerm.findFirst({
            where: { schoolId, sessionId: academicSessionId },
            orderBy: { id: "desc" },
            select: { id: true }
        });
        return latest?.id;
    }

    async computeBroadsheet(input: {
        classId: number;
        schoolId: number;
        academicSessionId: number;
        subjectIds: number[];  // admin passes all, teacher passes only theirs
        /** A group's id; null means only the students in no group; undefined means everyone. */
        classGroupId?: number | null;
        termId?: number;
    }) {
        const { classId, schoolId, academicSessionId, subjectIds, classGroupId } = input;

        // Resolved, never left open: an open term sums every term's scores.
        const termId = await this.resolveTermForSession(schoolId, academicSessionId, input.termId);

        // 1. Get students in this class for this session
        const students = await prisma.student.findMany({
            where: {
                classId, schoolId, academicSessionId, status: "active",
                ...(classGroupId === undefined ? {} : { classGroupId })
            },
            select: {
                id: true,
                surname: true,
                name: true,
                otherNames: true,
                registrationNumber: true
            }
        });

        // 2. Get grading scheme for this class
        const schemeClass = await prisma.gradingSchemeClass.findUnique({
            where: { classId },
            include: { scheme: { include: { grades: true } } }
        });

        if (!schemeClass) throw new Error("No grading scheme assigned to this class");

        const rules = [...schemeClass.scheme.grades].sort((a, b) => b.minScore - a.minScore);

        // 3. Get all subjects with their CAs and Exams for students in this scope
        const studentIds = students.map((student) => student.id);
        const subjects = await prisma.subject.findMany({
            where: { id: { in: subjectIds } },
            select: {
                id: true,
                name: true,
                continuousAssessments: {
                    where: { classId },
                    select: {
                        id: true,
                        caResults: {
                            where: { academicSessionId, studentId: { in: studentIds }, ...(termId ? { termId } : {}) },
                            select: { studentId: true, score: true }
                        }
                    }
                },
                exams: {
                    where: { classId },
                    select: {
                        id: true,
                        examResults: {
                            where: { academicSessionId, studentId: { in: studentIds }, ...(termId ? { termId } : {}) },
                            select: { studentId: true, score: true }
                        }
                    }
                }
            }
        });
        const scopedStudentIds = new Set(studentIds);
        const scoredSubjects = subjects.filter((subject) =>
            subject.continuousAssessments.some((ca) => ca.caResults.some((result) => typeof result.studentId === "number" && scopedStudentIds.has(result.studentId))) ||
            subject.exams.some((exam) => exam.examResults.some((result) => typeof result.studentId === "number" && scopedStudentIds.has(result.studentId)))
        );

        // 4. Build rows — one row per student
        const rows = students.map((student) => {
            let grandTotal = 0;

            // For each subject compute caTotal + examTotal + grade
            const scores: Record<string, {
                caTotal: number;
                examTotal: number;
                subjectTotal: number;
                grade: string | null;
                remark: string | null;
                hasScores: boolean;
            }> = {};

            for (const subject of scoredSubjects) {
                const caTotal = subject.continuousAssessments.reduce((acc, ca) => {
                    const result = ca.caResults.find((r) => r.studentId === student.id);
                    return acc + Number(result?.score ?? 0);
                }, 0);

                const examTotal = subject.exams.reduce((acc, exam) => {
                    const result = exam.examResults.find((r) => r.studentId === student.id);
                    return acc + Number(result?.score ?? 0);
                }, 0);

                // A recorded zero counts; a student with no result row at all in the
                // subject does not offer it, which totals alone cannot distinguish.
                const hasScores =
                    subject.continuousAssessments.some((ca) => ca.caResults.some((r) => r.studentId === student.id && r.score != null)) ||
                    subject.exams.some((exam) => exam.examResults.some((r) => r.studentId === student.id && r.score != null));

                const subjectTotal = caTotal + examTotal;
                const matched = rules.find((r) => subjectTotal >= r.minScore && subjectTotal <= r.maxScore);

                grandTotal += subjectTotal;

                scores[subject.name] = {
                    caTotal,
                    examTotal,
                    subjectTotal,
                    grade: matched?.grade ?? null,
                    remark: matched?.remark ?? null,
                    hasScores
                };
            }

            return {
                studentId: student.id,
                studentName: `${student.surname} ${student.name} ${student.otherNames ?? ""}`.trim(),
                registrationNumber: student.registrationNumber,
                scores,       // keyed by subject name
                grandTotal
            };
        });

        // 5. Add position — sort by grandTotal descending
        const usePosition = schemeClass.scheme.usePosition;

        const sorted = [...rows].sort((a, b) => b.grandTotal - a.grandTotal);

        const finalRows = sorted.map((row, index) => ({
            ...row,
            position: usePosition ? index + 1 : null
        }));

        return {
            classId,
            academicSessionId,
            subjectIds: scoredSubjects.map((s) => s.id),
            subjects: scoredSubjects.map((s) => s.name),
            usePosition,
            rows: finalRows
        };
    }

    async getAdminBroadsheet(input: {
        classId?: number;
        schoolId: number;
        academicSessionId?: number;
        classGroupId?: number;
        termId?: number;
        /** A prisma `where` on Class that limits which classes are listed (campus scope). */
        classScope?: Record<string, unknown>;
    }) {
        const { classId, schoolId, academicSessionId, classGroupId, termId, classScope = {} } = input;

        // Get active/latest session if not provided
        let sessionId = academicSessionId;
        if (!sessionId) {
            const activeSession = await prisma.academicSession.findFirst({
                where: { schoolId, isActive: true },
                select: { id: true }
            });

            if (!activeSession) {
                const latestSession = await prisma.academicSession.findFirst({
                    where: { schoolId },
                    orderBy: { createdAt: "desc" },
                    select: { id: true }
                });
                if (!latestSession) throw new Error("No academic session found");
                sessionId = latestSession.id;
            } else {
                sessionId = activeSession.id;
            }
        }

        // Get all classes if classId not provided
        let classIds: number[] = [];
        if (classId) {
            classIds = [classId];
        } else {
            const classes = await prisma.class.findMany({
                where: { schoolId, ...classScope },
                select: { id: true }
            });
            classIds = classes.map(c => c.id);
            if (classIds.length === 0) throw new Error("No classes found for this school");
        }

        // Fetch broadsheets for all applicable classes
        const results = await Promise.all(
            classIds.map(async (cId) => {
                const classRecord = await prisma.class.findFirst({
                    where: { id: cId, schoolId },
                    select: {
                        id: true,
                        name: true,
                        customName: true,
                        staff: { select: { name: true } }
                    }
                });

                if (!classRecord) return null;

                // Get ALL subjects assigned to this class
                const classSubjects = await prisma.classSubject.findMany({
                    where: { classId: cId },
                    select: { subjectId: true }
                });

                if (classSubjects.length === 0) return null;

                const subjectIds = classSubjects.map((cs) => cs.subjectId);

                const broadsheet = await this.computeBroadsheet({
                    classId: cId,
                    schoolId,
                    academicSessionId: sessionId,
                    subjectIds,
                    classGroupId,
                    termId
                });

                return {
                    ...broadsheet,
                    className: classRecord.name,
                    classTeacher: classRecord.staff?.name ?? null,
                    sessionName: (await prisma.academicSession.findUnique({
                        where: { id: sessionId },
                        select: { name: true }
                    }))?.name ?? null
                };
            })
        );

        return results.filter(Boolean);
    }

    async publishResults(input: {
        classId: number;
        subjectId: number;
        academicSessionId: number;
        schoolId: number;
        adminId: number;
        termId?: number;
        /**
         * Publish only one scope's students: a class group's id, or 0 for the
         * students in no group. Left out, the whole class is published at once
         * (the original behaviour, still used for legacy submissions).
         */
        scope?: number;
    }) {
        const { classId, subjectId, academicSessionId, schoolId, adminId, scope } = input;

        // 1. Verify class and subject belong to this school
        const classRecord = await prisma.class.findFirst({
            where: { id: classId, schoolId },
            select: { id: true }
        });
        if (!classRecord) throw new Error("Class not found or does not belong to your school");

        const subject = await prisma.subject.findFirst({
            where: { id: subjectId, schoolId },
            select: { id: true, name: true }
        });
        if (!subject) throw new Error("Subject not found or does not belong to your school");

        // 2. The term being published. A publication freezes one term's results,
        // so it is always for a known term — never "whatever the session holds".
        const resolvedTermId = await this.resolveTermForSession(schoolId, academicSessionId, input.termId);
        if (!resolvedTermId) {
            throw new Error("This session has no term yet. Create and activate a term before publishing.");
        }

        // 3. Block re-publication, per term (publishing Second Term must not be
        // refused because First Term was published). A scoped publication only
        // counts the students it covers: group B can still be published after A.
        const alreadyPublished = await prisma.publishedResult.findFirst({
            where: { classId, subjectId, academicSessionId, termId: resolvedTermId },
            select: { id: true }
        });
        if (alreadyPublished && scope === undefined) {
            throw new Error("Results for this class, subject and term have already been published");
        }

        // 4. Compute live results using existing broadsheet logic. The term is
        // passed so the snapshot holds this term's scores, not a sum of all of them.
        // Positions are ranked among the scope's own students.
        const computed = await this.computeBroadsheet({
            classId,
            schoolId,
            academicSessionId,
            subjectIds: [subjectId],
            termId: resolvedTermId,
            ...(scope === undefined ? {} : { classGroupId: scope === 0 ? null : scope })
        });

        let rowsToWrite = computed.rows;
        if (alreadyPublished) {
            const have = await prisma.publishedResultRow.findMany({
                where: { publishedResultId: alreadyPublished.id, studentId: { in: computed.rows.map((r) => r.studentId) } },
                select: { studentId: true }
            });
            const haveIds = new Set(have.map((h) => h.studentId));
            rowsToWrite = computed.rows.filter((r) => !haveIds.has(r.studentId));
            if (rowsToWrite.length === 0) {
                throw new Error("Results for this class, subject and term have already been published");
            }
        }
        // A scoped publication of an empty group is a mistake; a whole-class one
        // keeps its original behaviour.
        if (rowsToWrite.length === 0 && scope !== undefined) {
            throw new Error("There are no students to publish results for");
        }

        // 5. Save snapshot in a transaction
        // Who gets a pop-up (phone or computer alerts) once it has committed. Filled inside the
        // transaction, used only after it: a pop-up for something that rolled back would be a lie.
        const publishedStudentIds: number[] = [];
        const parentAlerts: Array<{ parentId: number; studentId: number; type: string; message: string }> = [];

        const outcome = await prisma.$transaction(async (tx) => {
            publishedStudentIds.length = 0;
            parentAlerts.length = 0;

            // The publication record: created by the first scope to be published,
            // filled in by the others. Two scopes approved at the same moment can
            // both try to create it; the unique key lets one through and the other
            // uses it.
            let publication = await tx.publishedResult.findFirst({
                where: { classId, subjectId, academicSessionId, termId: resolvedTermId }
            });
            if (!publication) {
                try {
                    publication = await tx.publishedResult.create({
                        data: {
                            classId,
                            subjectId,
                            academicSessionId,
                            termId: resolvedTermId,
                            publishedByAdminId: adminId
                        }
                    });
                } catch (error: any) {
                    if (error?.code !== "P2002") throw error;
                    publication = await tx.publishedResult.findFirst({
                        where: { classId, subjectId, academicSessionId, termId: resolvedTermId }
                    });
                }
            }
            if (!publication) throw new Error("Could not record the publication");

            // Save each student's row as a frozen snapshot. A student with no
            // recorded score in this subject gets no row: a frozen 0 would put
            // the subject on their card as an F and drag their session average.
            await tx.publishedResultRow.createMany({
                data: rowsToWrite
                    .filter((row) => Object.values(row.scores)[0]?.hasScores)
                    .map((row) => {
                    const subjectScores = Object.values(row.scores)[0]; // only one subject

                    return {
                        publishedResultId: publication.id,
                        studentId: row.studentId,
                        caTotal: subjectScores.caTotal,
                        examTotal: subjectScores.examTotal,
                        total: subjectScores.subjectTotal,
                        grade: subjectScores.grade,
                        position: row.position
                    };
                })
            });

            // Notify every student in the published class — separate from the
            // low_grade ParentAlert below, which only fires for under-40 scores.
            await tx.userNotification.createMany({
                data: rowsToWrite.map((row) => ({
                    recipientType: "student",
                    recipientId: row.studentId,
                    schoolId,
                    title: "Results published",
                    message: `Your result for ${subject.name} has been published.`,
                    type: "result_published"
                }))
            });
            for (const row of rowsToWrite) publishedStudentIds.push(row.studentId);

            // Delete the legacy submission after publishing (it's been approved).
            // A scoped publication belongs to the class-teacher workflow, whose
            // submissions are kept as the record.
            if (scope === undefined) {
                await tx.resultSubmission.deleteMany({
                    where: {
                        classId,
                        subjectId,
                        academicSessionId,
                        termId: resolvedTermId,
                        status: "PENDING"
                    }
                });
            }

            // Child Performance Alerts: tell a linked parent how their child did in a newly-published
            // result. A score below the pass mark (40, matching this codebase's own default grading
            // scheme) is a "low_grade" alert; a pass is a plain "result_published" one (so parents also
            // hear the good news). A student with NO recorded score has no result row above and gets
            // neither: counting their missing score as 0 would tell a parent their child failed.
            const LOW_GRADE_THRESHOLD = 40;
            const totalOf = (row: (typeof rowsToWrite)[number]) => (Object.values(row.scores)[0] as { subjectTotal: number }).subjectTotal;
            const scoredRows = rowsToWrite.filter((row) => Object.values(row.scores)[0]?.hasScores);
            const lowScoringStudentIds = new Set(scoredRows.filter((row) => totalOf(row) < LOW_GRADE_THRESHOLD).map((row) => row.studentId));
            const passingStudentIds = new Set(scoredRows.filter((row) => totalOf(row) >= LOW_GRADE_THRESHOLD).map((row) => row.studentId));

            if (scoredRows.length > 0) {
                const linkedStudents = await tx.student.findMany({
                    where: { id: { in: scoredRows.map((row) => row.studentId) }, parentId: { not: null } },
                    select: { id: true, parentId: true, name: true, surname: true }
                });

                // A class is approved subject by subject, seconds apart: one "results published" alert per
                // child is enough for that whole burst, so a child who already has one from the last ten
                // minutes gets no second. (The low-grade alerts name their subject, so each one is kept.)
                const passingLinked = linkedStudents.filter((s) => passingStudentIds.has(s.id));
                const recentlyTold = new Set<number>();
                if (passingLinked.length > 0) {
                    const recent = await tx.parentAlert.findMany({
                        where: {
                            type: "result_published",
                            studentId: { in: passingLinked.map((s) => s.id) },
                            createdAt: { gte: new Date(Date.now() - RESULT_ALERT_WINDOW_MS) }
                        },
                        select: { studentId: true }
                    });
                    (recent ?? []).forEach((alert) => recentlyTold.add(alert.studentId));
                }

                const alertRows = linkedStudents.flatMap((s) => {
                    if (lowScoringStudentIds.has(s.id)) {
                        return [{
                            parentId: s.parentId as number,
                            studentId: s.id,
                            type: "low_grade",
                            message: `${s.name} ${s.surname} scored below the pass mark in ${subject.name}`
                        }];
                    }
                    if (passingStudentIds.has(s.id) && !recentlyTold.has(s.id)) {
                        return [{
                            parentId: s.parentId as number,
                            studentId: s.id,
                            type: "result_published",
                            message: `New results have been published for ${s.name} ${s.surname}.`
                        }];
                    }
                    return [];
                });

                if (alertRows.length > 0) {
                    await tx.parentAlert.createMany({ data: alertRows });
                    parentAlerts.push(...alertRows);
                }
            }

            return {
                publicationId: publication.id,
                classId,
                subjectId,
                academicSessionId,
                termId: resolvedTermId,
                publishedAt: publication.publishedAt,
                totalStudents: rowsToWrite.length
            };
        }, { timeout: 20000 });

        // The transaction has committed: now the pop-ups. Not awaited and unable to throw, so the
        // publication can never fail, or wait, because of one. A student gets one "Results published" row
        // per subject within seconds, so repeats within five minutes are folded into one pop-up. Because
        // the first subject's pop-up stands for all of them, its text must not name a subject (the bell
        // rows above still do).
        try {
            if (publishedStudentIds.length > 0) {
                const sent = PushService.notifyUsers("student", publishedStudentIds, {
                    title: "Results published",
                    body: "Your results have been published. Open Qalox to see them.",
                    url: "/student/check-result",
                    tag: "results-published"
                }, { collapseSeconds: 300 });
                if (sent && typeof sent.catch === "function") sent.catch(() => {});
            }
            if (parentAlerts.length > 0) {
                const sent = PushService.notifyParentAlerts(parentAlerts);
                if (sent && typeof sent.catch === "function") sent.catch(() => {});
            }
        } catch (err) {
            // A pop-up is only a bonus: the results are published.
        }

        return outcome;
    }

    async unpublishResults(publishedResultId: number, schoolId: number, adminId?: number, classScope: Record<string, unknown> = {}) {
        const publishedResult = await prisma.publishedResult.findFirst({
            where: {
                id: publishedResultId,
                class: { schoolId, ...classScope }
            },
            select: {
                id: true,
                classId: true,
                subjectId: true,
                academicSessionId: true,
                termId: true,
                class: { select: { name: true } },
                subject: { select: { name: true } },
                academicSession: { select: { name: true } }
            }
        });

        if (!publishedResult) {
            throw new Error("Published result not found or does not belong to your school");
        }

        return prisma.$transaction(async (tx) => {
            await tx.publishedResultRow.deleteMany({
                where: { publishedResultId }
            });

            await tx.publishedResult.delete({
                where: { id: publishedResultId }
            });

            // The class has to be corrected and resubmitted: give it back to the
            // class teacher, with the unpublish on the record.
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            await require("./ResultWorkflowService").reopenAfterUnpublish(tx, {
                schoolId,
                classId: publishedResult.classId,
                sessionId: publishedResult.academicSessionId,
                termId: publishedResult.termId,
                subjectId: publishedResult.subjectId,
                adminId: adminId ?? 0
            });

            return {
                unpublished: true,
                message: `Results for ${publishedResult.class.name} - ${publishedResult.subject.name} have been unpublished`,
                data: {
                    classId: publishedResult.classId,
                    subjectId: publishedResult.subjectId,
                    academicSessionId: publishedResult.academicSessionId
                }
            };
        });
    }

    // Admin gets all pending submissions for their school
    async getPendingSubmissions(input: {
        schoolId: number;
        campusId?: number;
        classId?: number;
        academicSessionId?: number;
        termId?: number;
        subjectId?: number;
        /** A prisma `where` on Class that limits the classes shown (campus scope). */
        classScope?: Record<string, unknown>;
    }) {
        const { schoolId, campusId, classId, academicSessionId, termId, subjectId, classScope = {} } = input;

        return prisma.resultSubmission.findMany({
            where: {
                status: "PENDING",
                class: {
                    schoolId,
                    ...(campusId && { campusId }),
                    ...classScope
                },
                ...(classId && { classId }),
                ...(academicSessionId && { academicSessionId }),
                ...(termId && { termId }),
                ...(subjectId && { subjectId })
            },
            select: {
                id: true,
                status: true,
                submittedAt: true,
                class: {
                    select: {
                        id: true,
                        name: true,
                        campus: { select: { id: true, name: true } }
                    }
                },
                subject: { select: { id: true, name: true } },
                academicSession: { select: { id: true, name: true } },
                term: { select: { id: true, name: true } },
                staff: { select: { id: true, name: true } }
            },
            orderBy: { submittedAt: "desc" }
        });
    }

    async getRejectedResults(input: {
        schoolId: number;
        campusId?: number;
        classId?: number;
        academicSessionId?: number;
        termId?: number;
        subjectId?: number;
        /** A prisma `where` on Class that limits the classes shown (campus scope). */
        classScope?: Record<string, unknown>;
    }) {
        const { schoolId, campusId, classId, academicSessionId, termId, subjectId, classScope = {} } = input;

        return prisma.resultSubmission.findMany({
            where: {
                status: "REJECTED",
                class: {
                    schoolId,
                    ...(campusId && { campusId }),
                    ...classScope
                },
                ...(classId && { classId }),
                ...(academicSessionId && { academicSessionId }),
                ...(termId && { termId }),
                ...(subjectId && { subjectId })
            },
            select: {
                id: true,
                status: true,
                submittedAt: true,
                class: {
                    select: {
                        id: true,
                        name: true,
                        campus: { select: { id: true, name: true } }
                    }
                },
                subject: { select: { id: true, name: true } },
                academicSession: { select: { id: true, name: true } },
                term: { select: { id: true, name: true } },
                staff: { select: { id: true, name: true } }
            },
            orderBy: { submittedAt: "desc" }
        });
    }

    async getPublishedResults(input: {
        schoolId: number;
        campusId?: number;
        classId?: number;
        academicSessionId?: number;
        termId?: number;
        subjectId?: number;
        /** A prisma `where` on Class that limits the classes shown (campus scope). */
        classScope?: Record<string, unknown>;
    }) {
        const { schoolId, campusId, classId, academicSessionId, termId, subjectId, classScope = {} } = input;

        return prisma.publishedResult.findMany({
            where: {
                class: {
                    schoolId,
                    ...(campusId && { campusId }),
                    ...classScope
                },
                ...(classId && { classId }),
                ...(academicSessionId && { academicSessionId }),
                ...(termId && { termId }),
                ...(subjectId && { subjectId })
            },
            select: {
                id: true,
                publishedAt: true,
                class: {
                    select: {
                        id: true,
                        name: true,
                        campus: { select: { id: true, name: true } }
                    }
                },
                subject: { select: { id: true, name: true } },
                academicSession: { select: { id: true, name: true } },
                term: { select: { id: true, name: true } },
                admin: { select: { id: true, name: true } }
            },
            orderBy: { publishedAt: "desc" }
        });
    }

    // Admin rejects a submission — unlocks scores for teacher
    async rejectSubmission(submissionId: number, schoolId: number, classScope: Record<string, unknown> = {}) {
        const submission = await prisma.resultSubmission.findFirst({
            where: { id: submissionId, class: { schoolId, ...classScope } },
            select: { id: true, status: true }
        });

        if (!submission) throw new Error("Submission not found");

        if (submission.status !== "PENDING") {
            throw new Error("Only pending submissions can be rejected");
        }

        // Delete the submission — this unlocks scores for the teacher
        await prisma.resultSubmission.delete({ where: { id: submissionId } });

        return { rejected: true, submissionId };
    }

    // Admin restores a rejected submission back to PENDING
    async restoreRejectedSubmission(submissionId: number, schoolId: number, classScope: Record<string, unknown> = {}) {
        const submission = await prisma.resultSubmission.findFirst({
            where: { id: submissionId, class: { schoolId, ...classScope } },
            select: {
                id: true,
                status: true,
                classId: true,
                subjectId: true,
                academicSessionId: true,
                staffId: true,
                submittedAt: true
            }
        });

        if (!submission) throw new Error("Submission not found");

        if (submission.status !== "REJECTED") {
            throw new Error("Only rejected submissions can be restored");
        }

        // Restore to PENDING status
        const restored = await prisma.resultSubmission.update({
            where: { id: submissionId },
            data: { status: "PENDING" },
            select: {
                id: true,
                status: true,
                submittedAt: true,
                class: { select: { id: true, name: true } },
                subject: { select: { id: true, name: true } },
                academicSession: { select: { id: true, name: true } },
                staff: { select: { id: true, name: true } }
            }
        });

        return {
            restored: true,
            message: "Submission restored to PENDING. Teacher can now resubmit.",
            data: restored
        };
    }

    async getStudentResult(input: {
        studentId?: number;
        classId?: number;
        schoolId: number;
        academicSessionId?: number;
        termId?: number;
        page: number;
        pageSize: number;
        /** A prisma `where` on Student that limits who is listed (campus scope). */
        studentScope?: Record<string, unknown>;
    }) {
        const { studentId, classId, schoolId, academicSessionId, page, pageSize, studentScope = {} } = input;

        // Get active/latest session if not provided
        let sessionId = academicSessionId;
        if (!sessionId) {
            const activeSession = await prisma.academicSession.findFirst({
                where: { schoolId, isActive: true },
                select: { id: true }
            });

            if (!activeSession) {
                const latestSession = await prisma.academicSession.findFirst({
                    where: { schoolId },
                    orderBy: { createdAt: "desc" },
                    select: { id: true }
                });
                if (!latestSession) throw new Error("No academic session found");
                sessionId = latestSession.id;
            } else {
                sessionId = activeSession.id;
            }
        }

        const termId = await this.resolveTermForSession(schoolId, sessionId, input.termId);

        // Build filter for students
        const studentFilter: any = { schoolId, academicSessionId: sessionId, ...studentScope };
        if (studentId) studentFilter.id = studentId;
        if (classId) studentFilter.classId = classId;

        // Get paginated students
        const [students, totalCount] = await Promise.all([
            prisma.student.findMany({
                where: studentFilter,
                select: { id: true, name: true, surname: true, classId: true, registrationNumber: true },
                skip: (page - 1) * pageSize,
                take: pageSize,
                orderBy: { surname: "asc" }
            }),
            prisma.student.count({ where: studentFilter })
        ]);

        // Fetch results for each student
        const results = await Promise.all(
            students.map(async (student) => {
                // Get class subjects
                const classSubjects = await prisma.classSubject.findMany({
                    where: { classId: student.classId },
                    select: { subjectId: true }
                });
                const subjectIds = classSubjects.map(cs => cs.subjectId);

                // Get CAs and Exams for each subject
                const subjectScores = await Promise.all(
                    subjectIds.map(async (sId) => {
                        const subject = await prisma.subject.findUnique({
                            where: { id: sId },
                            select: { name: true }
                        });

                        const cas = await prisma.continuousAssessment.findMany({
                            where: { classId: student.classId, subjectId: sId },
                            include: {
                                caResults: {
                                    where: { studentId: student.id, academicSessionId: sessionId, ...(termId ? { termId } : {}) }
                                }
                            }
                        });

                        const exams = await prisma.exam.findMany({
                            where: { classId: student.classId, subjectId: sId },
                            include: {
                                examResults: {
                                    where: { studentId: student.id, academicSessionId: sessionId, ...(termId ? { termId } : {}) }
                                }
                            }
                        });

                        const caTotal = cas.reduce((acc, ca) =>
                            acc + Number(ca.caResults[0]?.score ?? 0), 0);
                        const examTotal = exams.reduce((acc, exam) =>
                            acc + Number(exam.examResults[0]?.score ?? 0), 0);

                        return {
                            subjectName: subject?.name,
                            caTotal,
                            examTotal
                        };
                    })
                );

                const grandTotal = subjectScores.reduce((acc, s) => acc + s.caTotal + s.examTotal, 0);

                return {
                    studentId: student.id,
                    studentName: `${student.surname} ${student.name}`,
                    registrationNumber: student.registrationNumber,
                    subjects: subjectScores,
                    grandTotal
                };
            })
        );

        const totalPages = Math.ceil(totalCount / pageSize);

        return {
            pagination: {
                page,
                pageSize,
                totalCount,
                totalPages
            },
            data: results
        };
    }


    async getTeacherResult(input: {
        staffId?: number;
        classId?: number;
        subjectId?: number;
        schoolId: number;
        academicSessionId?: number;
        page: number;
        pageSize: number;
        termId?: number;
        /** A prisma `where` on Staff that limits which teachers are listed (campus scope). */
        staffScope?: Record<string, unknown>;
    }) {
        const { staffId, classId, subjectId, schoolId, academicSessionId, page, pageSize, termId, staffScope = {} } = input;

        // Resolve academic session
        let sessionId = academicSessionId;
        if (!sessionId) {
            const activeSession = await prisma.academicSession.findFirst({
                where: { schoolId, isActive: true },
                select: { id: true, name: true }
            });

            if (!activeSession) {
                const latestSession = await prisma.academicSession.findFirst({
                    where: { schoolId },
                    orderBy: { createdAt: "desc" },
                    select: { id: true, name: true }
                });
                if (!latestSession) throw new Error("No academic session found");
                sessionId = latestSession.id;
            } else {
                sessionId = activeSession.id;
            }
        }

        // Resolve term
        let resolvedTermId = termId;
        if (!resolvedTermId) {
            const activeTerm = await prisma.academicTerm.findFirst({
                where: { sessionId, isActive: true },
                select: { id: true, name: true }
            });
            resolvedTermId = activeTerm?.id;
        }

        // Get teacher with assignment if specific class/subject provided
        if (staffId && classId && subjectId) {
            const teacher = await prisma.staff.findFirst({
                where: { id: staffId, schoolId, ...staffScope },
                select: {
                    id: true,
                    name: true,
                    registrationNumber: true,
                    gender: true
                }
            });

            if (!teacher) throw new Error("Teacher not found");

            // Get class and subject info
            const classRecord = await prisma.class.findFirst({
                where: { id: classId, schoolId },
                select: { id: true, name: true, campus: { select: { name: true } } }
            });

            const subject = await prisma.subject.findUnique({
                where: { id: subjectId },
                select: { id: true, name: true, code: true }
            });

            const session = await prisma.academicSession.findUnique({
                where: { id: sessionId },
                select: { id: true, name: true }
            });

            const term = resolvedTermId ? await prisma.academicTerm.findUnique({
                where: { id: resolvedTermId },
                select: { id: true, name: true }
            }) : null;

            // Get all students in the class with their scores
            const classStudents = await prisma.student.findMany({
                where: { classId },
                select: { id: true, registrationNumber: true, name: true, surname: true }
            });

            // Get CA and Exam scores for each student
            const students = await Promise.all(
                classStudents.map(async (student) => {
                    const cas = await prisma.continuousAssessment.findMany({
                        where: { classId, subjectId },
                        select: {
                            id: true,
                            name: true,
                            maxScore: true,
                            caResults: {
                                where: { studentId: student.id, academicSessionId: sessionId, ...(resolvedTermId ? { termId: resolvedTermId } : {}) },
                                select: { score: true }
                            }
                        },
                        orderBy: { name: "asc" }
                    });

                    const exams = await prisma.exam.findMany({
                        where: { classId, subjectId },
                        select: {
                            id: true,
                            name: true,
                            maxScore: true,
                            examResults: {
                                where: { studentId: student.id, academicSessionId: sessionId, ...(resolvedTermId ? { termId: resolvedTermId } : {}) },
                                select: { score: true }
                            }
                        },
                        orderBy: { name: "asc" }
                    });

                    const caTotal = cas.reduce((sum, ca) => sum + Number(ca.caResults[0]?.score ?? 0), 0);
                    const examTotal = exams.reduce((sum, exam) => sum + Number(exam.examResults[0]?.score ?? 0), 0);
                    const total = caTotal + examTotal;

                    // Get grade
                    const gradingScheme = await prisma.gradingScheme.findFirst({
                        where: {
                            classes: { some: { classId } }
                        },
                        select: {
                            grades: { orderBy: { minScore: "desc" } }
                        }
                    });

                    const grade = gradingScheme?.grades.find(g => total >= g.minScore && total <= g.maxScore);

                    // Get remark scheme remark
                    const remarkScheme = await prisma.remarkScheme.findUnique({
                        where: { schoolId },
                        select: { rules: { orderBy: { minScore: "desc" } } }
                    });

                    return {
                        registrationNumber: student.registrationNumber,
                        studentName: `${student.surname} ${student.name}`,
                        cas: cas.map((ca, idx) => ({
                            name: ca.name,
                            score: ca.caResults[0]?.score ?? null
                        })),
                        caScore: caTotal,
                        examScore: exams.length > 0 ? exams[0].examResults[0]?.score ?? null : null,
                        total,
                        grade: grade?.grade ?? "N/A",
                        remarks: grade?.remark || ""
                    };
                })
            );

            // Get date submitted (latest result submission)
            const latestSubmission = await prisma.resultSubmission.findFirst({
                where: {
                    classId,
                    subjectId,
                    staffId,
                    academicSessionId: sessionId,
                    ...(resolvedTermId ? { termId: resolvedTermId } : {})
                },
                select: { submittedAt: true },
                orderBy: { submittedAt: "desc" }
            });

            return {
                teacherInformation: {
                    name: teacher.name,
                    registrationNumber: teacher.registrationNumber,
                    gender: teacher.gender,
                    subject: subject?.name,
                    subjectCode: subject?.code,
                    class: classRecord?.name,
                    campus: classRecord?.campus?.name ?? "N/A",
                    session: session?.name,
                    academicYear: session?.name,
                    term: term?.name,
                    dateSubmitted: latestSubmission?.submittedAt ? latestSubmission.submittedAt.toISOString().split('T')[0] : null
                },
                students: students.slice((page - 1) * pageSize, page * pageSize),
                pagination: {
                    page,
                    pageSize,
                    totalCount: students.length,
                    totalPages: Math.ceil(students.length / pageSize)
                }
            };
        }

        // If no specific assignment, list all teacher assignments
        const teacher = staffId ? await prisma.staff.findFirst({
            where: { id: staffId, schoolId, ...staffScope },
            select: { id: true, name: true, registrationNumber: true, gender: true }
        }) : null;

        const teacherFilter: any = { schoolId, ...staffScope };
        if (staffId) teacherFilter.id = staffId;

        const [teachers, totalCount] = await Promise.all([
            prisma.staff.findMany({
                where: teacherFilter,
                select: { id: true, name: true, registrationNumber: true, gender: true },
                skip: (page - 1) * pageSize,
                take: pageSize,
                orderBy: { name: "asc" }
            }),
            prisma.staff.count({ where: teacherFilter })
        ]);

        const results = await Promise.all(
            teachers.map(async (t) => {
                const assignments = await prisma.teacherAssignment.findMany({
                    where: { staffId: t.id },
                    include: {
                        class: { select: { id: true, name: true } },
                        subject: { select: { id: true, name: true } }
                    },
                    distinct: ["classId", "subjectId"]
                });

                return {
                    staffId: t.id,
                    staffName: t.name,
                    registrationNumber: t.registrationNumber,
                    gender: t.gender,
                    assignments: assignments.map(a => ({
                        classId: a.classId,
                        className: a.class?.name,
                        subjectId: a.subjectId,
                        subjectName: a.subject?.name
                    }))
                };
            })
        );

        return {
            pagination: {
                page,
                pageSize,
                totalCount,
                totalPages: Math.ceil(totalCount / pageSize)
            },
            data: results
        };
    }


    async scheduleExam(input: { examId: number; schoolId: number; scheduledDate: Date; classScope?: Record<string, unknown> }) {
        const { examId, schoolId, scheduledDate, classScope = {} } = input;

        const exam = await prisma.exam.findFirst({
            where: { id: examId, class: { schoolId, ...classScope } },
            select: { id: true }
        });

        if (!exam) throw new Error("Exam not found or does not belong to your school");

        return prisma.exam.update({
            where: { id: examId },
            data: { scheduledDate },
            select: { id: true, name: true, scheduledDate: true, class: { select: { name: true } } }
        });
    }

    async createRemarkScheme(input: {
        schoolId: number;
        name: string;
        rules: Array<{ minScore: number; maxScore: number; remark: string }>;
    }) {
        const { schoolId, name, rules } = input;

        const scheme = await prisma.remarkScheme.upsert({
            where: { schoolId },
            create: {
                schoolId,
                name,
                rules: {
                    create: rules.map(r => ({
                        minScore: r.minScore,
                        maxScore: r.maxScore,
                        remark: r.remark
                    }))
                }
            },
            update: {
                name,
                rules: {
                    deleteMany: {},
                    create: rules.map(r => ({
                        minScore: r.minScore,
                        maxScore: r.maxScore,
                        remark: r.remark
                    }))
                }
            },
            include: { rules: true }
        });

        return scheme;
    }

    async addRemarkRules(input: {
        schemeId: number;
        schoolId: number;
        rules: Array<{ minScore: number; maxScore: number; remark: string }>;
    }) {
        const { schemeId, schoolId, rules } = input;

        const scheme = await prisma.remarkScheme.findFirst({
            where: { id: schemeId, schoolId }
        });

        if (!scheme) {
            throw new Error("Remark scheme not found or does not belong to your school");
        }

        const createdRules = await prisma.remarkRule.createMany({
            data: rules.map(r => ({
                schemeId,
                minScore: r.minScore,
                maxScore: r.maxScore,
                remark: r.remark
            }))
        });

        const updatedScheme = await prisma.remarkScheme.findUnique({
            where: { id: schemeId },
            include: { rules: { orderBy: { minScore: "desc" } } }
        });

        return updatedScheme;
    }

    async getRemarkScheme(schoolId: number) {
        const scheme = await prisma.remarkScheme.findUnique({
            where: { schoolId },
            include: { rules: { orderBy: { minScore: "desc" } } }
        });

        if (!scheme) {
            throw new Error("No remark scheme found for this school");
        }

        return scheme;
    }

    /**
     * The school's remark scheme with its rules (highest range first, the order the report
     * card tries them), or null when it has none. Unlike getRemarkScheme, having no scheme
     * is an ordinary answer here, not an error.
     */
    async findRemarkScheme(schoolId: number) {
        return prisma.remarkScheme.findUnique({
            where: { schoolId },
            include: { rules: { orderBy: { minScore: "desc" } } }
        });
    }

    /**
     * Replaces a scheme's name and all of its rules in one transaction: the old rules go and
     * the new ones are created, and if any step fails nothing has changed. Returns the scheme
     * with its rules, or null when it is not this school's.
     */
    async updateRemarkScheme(input: {
        schemeId: number;
        schoolId: number;
        name: string;
        rules: Array<{ minScore: number; maxScore: number; remark: string }>;
    }) {
        const { schemeId, schoolId, name, rules } = input;

        return prisma.$transaction(async (tx) => {
            const scheme = await tx.remarkScheme.findFirst({
                where: { id: schemeId, schoolId },
                select: { id: true }
            });
            if (!scheme) return null;

            // Each statement below is tied to the school again, so none of them could reach
            // another school's rows even if the lookup above were ever changed.
            await tx.remarkRule.deleteMany({ where: { schemeId, scheme: { schoolId } } });
            await tx.remarkRule.createMany({
                data: rules.map(r => ({
                    schemeId,
                    minScore: r.minScore,
                    maxScore: r.maxScore,
                    // The route's validator trims its own copy and passes the original on, so
                    // the text is trimmed here, where it is saved.
                    remark: r.remark.trim()
                }))
            });

            return tx.remarkScheme.update({
                where: { id: schemeId, schoolId },
                data: { name: name.trim() },
                include: { rules: { orderBy: { minScore: "desc" } } }
            });
        });
    }

    /**
     * Deletes a scheme and all of its rules in one transaction. The rules have no cascade, so
     * they go first or the database refuses to delete the scheme. Remarks a teacher wrote by
     * hand live in StudentTermRemark and are not touched; report cards simply show no
     * automatic remark until a new scheme is made. Returns null when the scheme is not
     * this school's.
     */
    async deleteRemarkScheme(input: { schemeId: number; schoolId: number }) {
        const { schemeId, schoolId } = input;

        return prisma.$transaction(async (tx) => {
            const scheme = await tx.remarkScheme.findFirst({
                where: { id: schemeId, schoolId },
                select: { id: true }
            });
            if (!scheme) return null;

            await tx.remarkRule.deleteMany({ where: { schemeId, scheme: { schoolId } } });
            await tx.remarkScheme.delete({ where: { id: schemeId, schoolId } });

            return { deleted: true, schemeId };
        });
    }

    async getStudentCompleteResult(input: {
        studentId: number;
        schoolId: number;
        academicSessionId?: number;
        termId?: number;
        /**
         * Only subjects the school has published for this class, session and term.
         * A student's own report card sets this; the admin's keeps showing live
         * scores for every subject.
         */
        publishedOnly?: boolean;
        /**
         * Only these subjects (the class teacher's draft card: accepted plus own).
         * Combined with publishedOnly it is the intersection.
         */
        subjectIds?: number[];
        /** The class the caller is asking about; a student enrolled elsewhere is refused. */
        expectClassId?: number;
        /**
         * Every classmate's total over the subjects on the card, already worked out
         * (from computeBroadsheet). Skips ranking the class again for each card.
         */
        classScores?: Array<{ studentId: number; score: number }>;
    }) {
        const { studentId, schoolId, academicSessionId, publishedOnly, subjectIds, expectClassId } = input;

        // Resolve academic session
        let sessionId = academicSessionId;
        if (!sessionId) {
            const activeSession = await prisma.academicSession.findFirst({
                where: { schoolId, isActive: true },
                select: { id: true, name: true }
            });
            if (!activeSession) {
                const latestSession = await prisma.academicSession.findFirst({
                    where: { schoolId },
                    orderBy: { createdAt: "desc" },
                    select: { id: true, name: true }
                });
                if (!latestSession) throw new Error("No academic session found");
                sessionId = latestSession.id;
            } else {
                sessionId = activeSession.id;
            }
        }

        // A report card is for one term. With none named it used to add up every
        // term in the session, which Second Term would have made wrong.
        const termId = await this.resolveTermForSession(schoolId, sessionId, input.termId);

        // Fetch student details
        const student = await prisma.student.findUnique({
            where: { id: studentId },
            select: {
                id: true,
                name: true,
                surname: true,
                otherNames: true,
                registrationNumber: true,
                dateOfBirth: true,
                gender: true,
                passportUrl: true,
                classId: true,
                classGroupId: true,
                campusId: true,
                class: { select: { id: true, name: true, customName: true, campusId: true, campus: { select: { name: true } } } },
                academicSessionId: true
            }
        });

        if (!student) throw new Error("Student not found");

        // The class they were in during THIS session. After a promotion the
        // student's own classId is the new class, and a report for last session
        // must still show, and be built from, the class it was earned in.
        const enrolledClassId = await getEnrolledClassId(prisma, studentId, sessionId, student.classId);
        if (enrolledClassId !== student.classId) {
            const enrolledClass = await prisma.class.findFirst({
                where: { id: enrolledClassId, schoolId },
                select: { id: true, name: true, customName: true, campusId: true, campus: { select: { name: true } } }
            });
            if (enrolledClass) {
                student.classId = enrolledClassId;
                student.class = enrolledClass;
            }
        }

        if (expectClassId !== undefined && student.classId !== expectClassId) {
            throw new Error("This student is not in that class");
        }

        // The campus's own name, logo and stamp when it has them; the school's otherwise.
        const school = await resolveBranding(prisma, {
            schoolId,
            campusId: effectiveCampusId(student)
        });
        const [schoolLogo, schoolStamp, schoolContact] = await Promise.all([
            schoolMediaUrl(school?.logoUrl),
            schoolMediaUrl(school?.stampUrl),
            // The address, phone and email the school registered with, for the card's heading.
            loadSchoolContact(prisma, schoolId)
        ]);

        // Fetch class subjects
        let classSubjects = await prisma.classSubject.findMany({
            where: { classId: student.classId },
            select: {
                subject: { select: { id: true, name: true, code: true } }
            }
        });

        if (subjectIds) {
            const wanted = new Set(subjectIds);
            classSubjects = classSubjects.filter((cs) => wanted.has(cs.subject.id));
        }

        if (publishedOnly) {
            // Published for THIS student: group A can be approved while group B is
            // still being reviewed, so the class having a publication is not enough.
            const publishedRows = await prisma.publishedResultRow.findMany({
                where: {
                    studentId,
                    publishedResult: {
                        classId: student.classId,
                        academicSessionId: sessionId,
                        ...(termId ? { termId } : {})
                    }
                },
                select: { publishedResult: { select: { subjectId: true } } }
            });
            const publishedIds = new Set(publishedRows.map((p: { publishedResult: { subjectId: number } }) => p.publishedResult.subjectId));
            classSubjects = classSubjects.filter((cs) => publishedIds.has(cs.subject.id));
        }

        const enrollment = await prisma.studentEnrollment.findUnique({
            where: { studentId_academicSessionId: { studentId, academicSessionId: sessionId } },
            select: { classGroupId: true }
        });
        const classmateIds: number[] = await classmateIdsForSession(prisma, {
            classId: student.classId,
            sessionId,
            classGroupId: enrollment ? enrollment.classGroupId : student.classGroupId
        });
        const scoredSubjectIds = await subjectIdsWithRecordedResults({
            classId: student.classId,
            subjectIds: classSubjects.map((cs) => cs.subject.id),
            studentIds: [...new Set([...classmateIds, studentId])],
            academicSessionId: sessionId,
            termId
        });
        classSubjects = classSubjects.filter((cs) => scoredSubjectIds.has(cs.subject.id));

        // Get grading scheme for the class
        const gradingScheme = await prisma.gradingScheme.findFirst({
            where: {
                classes: { some: { classId: student.classId } }
            },
            select: {
                usePosition: true,
                grades: { orderBy: { minScore: "desc" } }
            }
        });
        // A position is only shown when the school's grading scheme for this class turns it on.
        const showPosition = gradingScheme?.usePosition === true;

        // Fetch results for each subject
        const allSubjects = await Promise.all(
            classSubjects.map(async (cs) => {
                const subject = cs.subject;
                const cas = await prisma.continuousAssessment.findMany({
                    where: { classId: student.classId, subjectId: subject.id },
                    select: {
                        id: true,
                        name: true,
                        maxScore: true,
                        caResults: {
                            where: { studentId, academicSessionId: sessionId, ...(termId ? { termId } : {}) },
                            select: { score: true }
                        }
                    },
                    orderBy: { name: "asc" }
                });

                const exams = await prisma.exam.findMany({
                    where: { classId: student.classId, subjectId: subject.id },
                    select: {
                        id: true,
                        name: true,
                        maxScore: true,
                        examResults: {
                            where: { studentId, academicSessionId: sessionId, ...(termId ? { termId } : {}) },
                            select: { score: true }
                        }
                    },
                    orderBy: { name: "asc" }
                });

                const caTotal = cas.reduce((sum, ca) => sum + Number(ca.caResults[0]?.score ?? 0), 0);
                const examTotal = exams.reduce((sum, exam) => sum + Number(exam.examResults[0]?.score ?? 0), 0);
                const subjectTotal = caTotal + examTotal;

                const grade = gradingScheme?.grades.find(g => subjectTotal >= g.minScore && subjectTotal <= g.maxScore);

                // A recorded zero counts; no result row at all in any CA or exam
                // means the student does not offer the subject.
                const hasScores =
                    cas.some((ca) => ca.caResults[0]?.score != null) ||
                    exams.some((exam) => exam.examResults[0]?.score != null);

                return {
                    id: subject.id,
                    name: subject.name,
                    code: subject.code,
                    cas: cas.map(ca => ({
                        id: ca.id,
                        name: ca.name,
                        maxScore: ca.maxScore,
                        score: ca.caResults[0]?.score ?? null
                    })),
                    exam: exams.length > 0 ? {
                        id: exams[0].id,
                        name: exams[0].name,
                        maxScore: exams[0].maxScore,
                        score: exams[0].examResults[0]?.score ?? null
                    } : null,
                    caTotal,
                    examTotal,
                    subjectTotal,
                    grade: grade?.grade ?? "N/A",
                    remark: grade?.remark ?? "",
                    hasScores
                };
            })
        );

        // A subject the student has no recorded score in does not offer them:
        // it is left off the card and out of the average, instead of printing
        // as 0 / F and dragging the average and overall grade down.
        const subjects = allSubjects
            .filter((s) => s.hasScores)
            .map(({ hasScores: _hasScores, ...s }) => s);

        // Calculate performance summary
        const totalScore = subjects.reduce((sum, s) => sum + s.subjectTotal, 0);
        const averageScore = subjects.length > 0 ? Math.round(totalScore / subjects.length) : 0;
        const overallGrade = gradingScheme?.grades.find(g => averageScore >= g.minScore && averageScore <= g.maxScore);

        // Get class position - rank students by total score
        // Who was in the class THAT session. Student.classId is where they are now,
        // so after a promotion it would rank this student against nobody.
        // The class's scores can be handed in (a whole class's cards are printed at once,
        // and ranking everyone again for every card would be slow); otherwise they are
        // worked out here. Either way the same subjects are summed.
        let classStudentScores: Array<{ studentId: number; score: number }>;
        if (!showPosition) {
            // Not shown, so nobody is ranked: skips the per-classmate score queries too.
            classStudentScores = [];
        } else if (input.classScores) {
            classStudentScores = input.classScores.map((entry) => ({ ...entry }));
        } else {
            // A class with groups ranks within the student's own group (SS 1 A is
            // ranked against SS 1 A), which is also how its results are approved.
            const classHasGroups = (await prisma.classGroup.count({ where: { classId: student.classId } })) > 0;
            let positionGroup: number | null | undefined = undefined;
            if (classHasGroups) {
                const enrollment = await prisma.studentEnrollment.findUnique({
                    where: { studentId_academicSessionId: { studentId, academicSessionId: sessionId } },
                    select: { classGroupId: true }
                });
                positionGroup = enrollment ? enrollment.classGroupId : (await prisma.student.findUnique({
                    where: { id: studentId }, select: { classGroupId: true }
                }))?.classGroupId ?? null;
            }
            const classmateIds: number[] = await classmateIdsForSession(prisma, {
                classId: student.classId,
                sessionId,
                classGroupId: positionGroup
            });
            const classStudents = classmateIds.map((id) => ({ id }));

            // Calculate scores for all students in class to determine position
            classStudentScores = await Promise.all(
                classStudents.map(async (cs) => {
                    // The same subjects the card lists, so a position is never decided by
                    // a subject the student cannot see.
                    const csSubjects = classSubjects.map((c) => ({ subject: { id: c.subject.id } }));

                    let csTotal = 0;
                    for (const subj of csSubjects) {
                        const cas = await prisma.continuousAssessment.findMany({
                            where: { classId: student.classId, subjectId: subj.subject.id },
                            select: {
                                caResults: {
                                    where: { studentId: cs.id, academicSessionId: sessionId, ...(termId ? { termId } : {}) },
                                    select: { score: true }
                                }
                            }
                        });
                        const exams = await prisma.exam.findMany({
                            where: { classId: student.classId, subjectId: subj.subject.id },
                            select: {
                                examResults: {
                                    where: { studentId: cs.id, academicSessionId: sessionId, ...(termId ? { termId } : {}) },
                                    select: { score: true }
                                }
                            }
                        });

                        const caTotal = cas.reduce((sum, ca) => sum + Number(ca.caResults[0]?.score ?? 0), 0);
                        const examTotal = exams.reduce((sum, exam) => sum + Number(exam.examResults[0]?.score ?? 0), 0);
                        csTotal += caTotal + examTotal;
                    }

                    return { studentId: cs.id, score: csTotal };
                })
            );


        }

        // Sort by score descending and find position
        const sortedByScore = classStudentScores.sort((a, b) => b.score - a.score);
        const classPosition = showPosition ? sortedByScore.findIndex(s => s.studentId === studentId) + 1 : null;

        // Fetch remark based on average score using RemarkScheme
        const remarkScheme = await prisma.remarkScheme.findUnique({
            where: { schoolId },
            select: { rules: { orderBy: { minScore: "desc" } } }
        });

        // The automatic remark from the score ranges; one the class teacher wrote
        // by hand for this student and term replaces it.
        const studentDisplayName = `${student.surname} ${student.name}`;
        const personalizedRemark = automaticRemark(remarkScheme?.rules ?? [], averageScore, studentDisplayName);
        const handWritten = termId
            ? await prisma.studentTermRemark.findUnique({
                where: { studentId_academicSessionId_termId: { studentId, academicSessionId: sessionId, termId } },
                select: { classTeacherRemark: true, principalRemark: true }
            })
            : null;

        // Get session and term names
        const session = await prisma.academicSession.findUnique({
            where: { id: sessionId },
            select: { id: true, name: true }
        });

        // Fetch all terms in session to find current and next term
        const sessionTerms = await prisma.academicTerm.findMany({
            where: { sessionId },
            select: { id: true, name: true, resumptionDate: true, createdAt: true }
        });
        const allTerms = orderTerms(sessionTerms);
        const currentTerm = termId ? allTerms.find((t: { id: number }) => t.id === termId) : null;

        // After the last term the school resumes in the next session's first term.
        // No date set means no date shown, never today's date.
        // By id: createdAt comes back as a date-only string (see util/prisma.js),
        // which cannot be compared, and sessions are created in order.
        const nextSession = await prisma.academicSession.findFirst({
            where: { schoolId, id: { gt: sessionId } },
            orderBy: { id: "asc" },
            select: { id: true }
        });
        const nextSessionTerms = nextSession
            ? await prisma.academicTerm.findMany({
                where: { sessionId: nextSession.id },
                select: { id: true, resumptionDate: true, createdAt: true }
            })
            : [];
        const schoolRecommendationDate = resumptionDateFor(allTerms, termId ?? null, nextSessionTerms);

        const sessionSummary = await loadSessionSummary(prisma, {
            schoolId,
            studentId,
            classId: student.classId,
            sessionId,
            termId: termId ?? null,
            sessionTerms: allTerms
        });

        // Everything still owed across every term, not just the term on the card.
        const fees = await prisma.studentFee.aggregate({
            where: { studentId, schoolId },
            _sum: { totalFee: true, amountPaid: true }
        });
        const outstandingFees = Math.max(0, (fees._sum.totalFee ?? 0) - (fees._sum.amountPaid ?? 0));

        return {
            school: {
                name: school?.name ?? null,
                logoUrl: schoolLogo,
                stampUrl: schoolStamp,
                address: schoolContact.address,
                phone: schoolContact.phone,
                email: schoolContact.email
            },
            studentInformation: {
                id: student.id,
                name: student.name,
                surname: student.surname,
                otherNames: student.otherNames,
                registrationNumber: student.registrationNumber,
                className: student.class.name,
                classId: student.classId,
                campus: student.class.campus?.name ?? "N/A",
                dateOfBirth: student.dateOfBirth,
                gender: student.gender,
                passportUrl: student.passportUrl
            },
            academicInfo: {
                academicSessionId: sessionId,
                academicSessionName: session?.name,
                termId: currentTerm?.id ?? null,
                termName: currentTerm?.name ?? null
            },
            subjects,
            performanceSummary: {
                totalScore,
                averageScore,
                classPosition: classPosition === null ? null : `${classPosition}`,
                showPosition,
                // How many were ranked, so "3" reads "3 of 25". Only worked out when
                // positions are shown; otherwise nobody was ranked.
                classSize: showPosition && classStudentScores.length > 0 ? classStudentScores.length : null,
                overallGrade: overallGrade?.grade ?? "N/A",
                sessionLength: allTerms.length,
                subjectCount: subjects.length
            },
            sessionSummary,
            feeSummary: { outstanding: outstandingFees },
            teacherRemark: effectiveRemark(handWritten?.classTeacherRemark, personalizedRemark),
            principalRemark: handWritten?.principalRemark ?? null,
            schoolRecommendationDate
        };
    }


}
