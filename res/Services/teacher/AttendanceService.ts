// src/services/teacher/AttendanceService.ts
import prisma from "../../util/prisma";
const logger = require("../../config/logger");
const bulkSms = require("../../Services/BulkSmsService");
const PushService = require("../../Services/PushService");
const { getSmsQuotaForSchool } = require("../../util/getSmsQuotaForSchool");
const { toInternationalFormat } = require("../../util/phoneFormat");
const { smsSenderIdFromSchoolName } = require("../../util/smsSenderId");

type AttendanceStatus = "present" | "absent" | "late";
type MarkRecord = { studentId: number; status: AttendanceStatus };

const toDateOnly = (date: string) => new Date(`${date}T00:00:00.000Z`);

export class AttendanceService {
    /**
     * Attendance belongs to the class teacher alone: the class's own class teacher when no
     * group is picked, or the group's class teacher when one is. A subject teacher who is
     * merely assigned to teach in the class is refused.
     */
    private async assertClassTeacher(staffId: number, schoolId: number, classId: number, groupId?: number | null) {
        const cls = await prisma.class.findFirst({ where: { id: classId, schoolId }, select: { staffId: true } });
        if (!cls) throw new Error("You are not the class teacher of this class");
        if (groupId != null) {
            const group = await prisma.classGroup.findFirst({ where: { id: groupId, classId }, select: { staffId: true } });
            if (!group) throw new Error("That group does not belong to the selected class");
            if (group.staffId !== staffId) throw new Error("You are not the class teacher of this class");
        } else if (cls.staffId !== staffId) {
            throw new Error("You are not the class teacher of this class");
        }
    }

    async markAttendance(input: { staffId: number; schoolId: number; classId: number; groupId?: number | null; date: string; records: MarkRecord[] }) {
        const { staffId, schoolId, classId, groupId, date, records } = input;
        await this.assertClassTeacher(staffId, schoolId, classId, groupId);

        if (!Array.isArray(records) || records.length === 0) {
            throw new Error("records must be a non-empty array");
        }

        // Only allow marking students who actually belong to this class/school
        // (and group, when one was selected — a teacher assigned to a class
        // shouldn't be able to mark students outside the group they picked).
        const validStudents = await prisma.student.findMany({
            where: { schoolId, classId, status: "active", ...(groupId != null ? { classGroupId: groupId } : {}), id: { in: records.map(r => r.studentId) } },
            select: { id: true, parentId: true, name: true, surname: true, guardianNumber: true },
        });
        const validById = new Map(validStudents.map(s => [s.id, s]));
        const toMark = records.filter(r => validById.has(r.studentId));

        const day = toDateOnly(date);

        // Parents to give a pop-up to once the register has committed. Filled inside the transaction,
        // used only after it: a pop-up for an alert that rolled back would be a lie.
        const absenceAlerts: Array<{ parentId: number; studentId: number; type: string; message: string }> = [];
        // The children who went from "not absent" to "absent" in THIS save. A register is saved again
        // whenever the teacher corrects one line, and the child who was already absent must not make the
        // parent's phone ring (or cost an SMS) a second time.
        const newlyAbsentIds = new Set<number>();

        await prisma.$transaction(async (tx) => {
            absenceAlerts.length = 0;
            newlyAbsentIds.clear();

            // Who was already marked absent on this date, read BEFORE the register is overwritten.
            const before = await tx.attendance.findMany({
                where: { date: day, studentId: { in: toMark.map(r => r.studentId) } },
                select: { studentId: true, status: true },
            });
            const alreadyAbsent = new Set((before ?? []).filter(b => b.status === "absent").map(b => b.studentId));

            for (const r of toMark) {
                await tx.attendance.upsert({
                    where: { studentId_date: { studentId: r.studentId, date: day } },
                    create: { studentId: r.studentId, classId, date: day, status: r.status, markedByStaffId: staffId },
                    update: { status: r.status, markedByStaffId: staffId },
                });
            }

            // Child Performance Alerts: notify a linked parent when their child is newly marked absent.
            const newlyAbsent = toMark.filter(r => r.status === "absent" && !alreadyAbsent.has(r.studentId));
            newlyAbsent.forEach(r => newlyAbsentIds.add(r.studentId));
            for (const r of newlyAbsent) {
                const student = validById.get(r.studentId)!;
                if (!student.parentId) continue;
                const alert = {
                    parentId: student.parentId,
                    studentId: student.id,
                    type: "absence",
                    message: `${student.name} ${student.surname} was marked absent on ${date}`,
                };
                await tx.parentAlert.create({ data: alert });
                absenceAlerts.push(alert);
            }
        }, { timeout: 20000 });

        // The register is saved for good: now the pop-ups. Not awaited and unable to throw, so marking
        // attendance can never fail, or wait, because of one.
        try {
            if (absenceAlerts.length > 0) {
                const sent = PushService.notifyParentAlerts(absenceAlerts);
                if (sent && typeof sent.catch === "function") sent.catch(() => {});
            }
        } catch (err) {
            // A pop-up is only a bonus: the attendance is recorded.
        }

        // Real SMS to the guardian's phone, on absence only — deliberately outside
        // the transaction above (a network call has no business holding a DB
        // transaction open, and an SMS failure must never roll back attendance
        // that's already been recorded). Never lets a quota/provider problem
        // fail the attendance-marking response itself.
        await this.sendAbsenceSms(schoolId, date, toMark.filter(r => newlyAbsentIds.has(r.studentId)), validById);

        return { marked: toMark.length, skipped: records.length - toMark.length };
    }

    private async sendAbsenceSms(
        schoolId: number,
        date: string,
        toMark: MarkRecord[],
        validById: Map<number, { id: number; parentId: number | null; name: string; surname: string; guardianNumber: string | null }>,
    ) {
        const newlyAbsent = toMark
            .filter(r => r.status === "absent")
            .map(r => validById.get(r.studentId)!)
            .filter(s => s.guardianNumber);

        if (newlyAbsent.length === 0) return;

        try {
            const school = await prisma.school.findUnique({
                where: { id: schoolId },
                select: { name: true, prefix: true, smsUsedThisTerm: true },
            });
            if (!school) return;

            const quotaPerTerm = await getSmsQuotaForSchool(schoolId);
            let remaining = quotaPerTerm - school.smsUsedThisTerm;
            let sentCount = 0;

            for (const student of newlyAbsent) {
                if (remaining <= 0) {
                    logger.warn("[ATTENDANCE_SMS] Quota exhausted — skipping", { schoolId, studentId: student.id });
                    break;
                }
                const phone = toInternationalFormat(student.guardianNumber);
                if (!phone) continue;

                try {
                    const result = await bulkSms.sendSms({
                        recipients: [phone],
                        message: `${school.name}: ${student.name} ${student.surname} was marked absent on ${date}.`,
                        sender: smsSenderIdFromSchoolName(school),
                    });
                    if (result.success) {
                        sentCount += result.totalSent;
                        remaining -= result.totalSent;
                    } else {
                        logger.warn("[ATTENDANCE_SMS] Send failed", { schoolId, studentId: student.id, status: result.status });
                    }
                } catch (err: any) {
                    logger.error("[ATTENDANCE_SMS] Send threw", { schoolId, studentId: student.id, error: err.message });
                }
            }

            if (sentCount > 0) {
                await prisma.school.update({ where: { id: schoolId }, data: { smsUsedThisTerm: { increment: sentCount } } });
            }
        } catch (err: any) {
            logger.error("[ATTENDANCE_SMS] Failed", { schoolId, error: err.message });
        }
    }

    async getAttendance(input: { staffId: number; schoolId: number; classId: number; groupId?: number | null; date: string }) {
        const { staffId, schoolId, classId, groupId, date } = input;
        await this.assertClassTeacher(staffId, schoolId, classId, groupId);

        const day = toDateOnly(date);

        const [students, records] = await Promise.all([
            prisma.student.findMany({
                where: { schoolId, classId, status: "active", ...(groupId != null ? { classGroupId: groupId } : {}) },
                select: { id: true, name: true, surname: true, otherNames: true, registrationNumber: true, gender: true },
                orderBy: { surname: "asc" },
            }),
            prisma.attendance.findMany({ where: { classId, date: day } }),
        ]);

        const byStudentId = new Map(records.map(r => [r.studentId, r.status]));

        return {
            date,
            classId,
            students: students.map(s => ({
                id: s.id,
                name: s.name,
                surname: s.surname,
                otherNames: s.otherNames,
                registrationNumber: s.registrationNumber,
                gender: s.gender,
                status: byStudentId.get(s.id) ?? null,
            })),
        };
    }

    async getAttendanceReport(input: { staffId: number; schoolId: number; classId: number; groupId?: number | null; startDate: string; endDate: string }) {
        const { staffId, schoolId, classId, groupId, startDate, endDate } = input;
        await this.assertClassTeacher(staffId, schoolId, classId, groupId);

        const [students, records] = await Promise.all([
            prisma.student.findMany({
                where: { schoolId, classId, status: "active", ...(groupId != null ? { classGroupId: groupId } : {}) },
                select: { id: true, name: true, surname: true, otherNames: true, registrationNumber: true },
                orderBy: { surname: "asc" },
            }),
            prisma.attendance.findMany({
                where: { classId, date: { gte: toDateOnly(startDate), lte: toDateOnly(endDate) } },
                orderBy: { date: "asc" },
            }),
        ]);

        const byStudent = new Map<number, { present: number; absent: number; late: number }>();
        students.forEach(s => byStudent.set(s.id, { present: 0, absent: 0, late: 0 }));

        const byDate = new Map<string, { present: number; absent: number; late: number }>();

        for (const r of records) {
            const dateKey = r.date.toISOString().slice(0, 10);
            const studentTotals = byStudent.get(r.studentId);
            if (studentTotals) studentTotals[r.status as AttendanceStatus] += 1;

            if (!byDate.has(dateKey)) byDate.set(dateKey, { present: 0, absent: 0, late: 0 });
            byDate.get(dateKey)![r.status as AttendanceStatus] += 1;
        }

        return {
            classId,
            startDate,
            endDate,
            byStudent: students.map(s => ({
                id: s.id,
                name: s.name,
                surname: s.surname,
                otherNames: s.otherNames,
                registrationNumber: s.registrationNumber,
                ...byStudent.get(s.id)!,
            })),
            byDate: [...byDate.entries()].map(([date, counts]) => ({ date, ...counts })),
        };
    }
}
