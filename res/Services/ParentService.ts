// src/services/ParentService.ts
import bcrypt from "bcryptjs";
import prisma from "../util/prisma";
import { AppError } from "../util/AppError";
import { generateReceiptNo } from "../util/receiptNo";
import { loadStudentFeeForReceipt, buildReceiptData } from "../util/receiptData";
import { schoolMediaUrl } from "../controller/public/publicController";
import { StudentResultService } from "./student/StudentResultService";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { resolveBranding } = require("../util/campusBranding");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const inAppFees = require("./InAppFeeService");

export class ParentService {
    /** Confirms the requesting parent actually owns this child before any read. */
    private async assertOwnsChild(parentId: number, studentId: number) {
        const student = await prisma.student.findFirst({ where: { id: studentId, parentId } });
        if (!student) throw new AppError("Child not found", 404);
        return student;
    }

    /**
     * The school's actual active term for this child — NOT derived from
     * whether any result has been published yet. A term with no published
     * results is still the current term.
     */
    private async getActiveTermName(schoolId: number): Promise<string | null> {
        const activeSession = await prisma.academicSession.findFirst({
            where: { schoolId, isActive: true },
            select: { id: true },
        });
        if (!activeSession) return null;

        const activeTerm = await prisma.academicTerm.findFirst({
            where: { sessionId: activeSession.id, isActive: true },
            select: { name: true },
        });
        return activeTerm?.name ?? null;
    }

    async getChildren(parentId: number) {
        const children = await prisma.student.findMany({
            where: { parentId },
            select: {
                id: true,
                name: true,
                surname: true,
                otherNames: true,
                registrationNumber: true,
                gender: true,
                passportUrl: true,
                schoolId: true,
                classId: true,
                class: { select: { id: true, name: true, customName: true, campusId: true } },
                campusId: true,
            },
            orderBy: { surname: "asc" },
        });

        return Promise.all(
            children.map(async (c) => {
                // Subjects the class actually takes — independent of whether a
                // result has been published for any of them yet.
                const [subjectCount, currentTerm, school] = await Promise.all([
                    prisma.classSubject.count({ where: { classId: c.classId } }),
                    this.getActiveTermName(c.schoolId),
                    resolveBranding(prisma, { schoolId: c.schoolId, campusId: c.campusId ?? c.class.campusId ?? null }),
                ]);
                const schoolLogo = await schoolMediaUrl(school?.logoUrl ?? null);

                return {
                    id: c.id,
                    name: c.name,
                    surname: c.surname,
                    otherNames: c.otherNames,
                    registrationNumber: c.registrationNumber,
                    gender: c.gender,
                    passportUrl: c.passportUrl,
                    className: c.class.customName ?? c.class.name,
                    subjectCount,
                    currentTerm,
                    schoolName: school?.name ?? null,
                    schoolLogo,
                    brandColor: school?.brandColor ?? null,
                };
            })
        );
    }

    /**
     * A child's report card: the same payload and component the school's admin
     * and the student see, limited to published subjects. Ownership is checked
     * first, and the school comes from the child's own record.
     */
    async getChildReportCard(parentId: number, studentId: number, academicSessionId?: number, termId?: number) {
        const student = await this.assertOwnsChild(parentId, studentId);
        return new StudentResultService().getReportCard(studentId, student.schoolId, academicSessionId, termId);
    }

    /** The sessions (with their terms) to choose from for a child's report card. */
    async getChildReportCardSessions(parentId: number, studentId: number) {
        const student = await this.assertOwnsChild(parentId, studentId);
        return new StudentResultService().getSessions(student.schoolId);
    }

    async getChildResults(parentId: number, studentId: number) {
        await this.assertOwnsChild(parentId, studentId);

        const rows = await prisma.publishedResultRow.findMany({
            where: { studentId },
            include: {
                publishedResult: {
                    select: {
                        subject: { select: { name: true } },
                        academicSession: { select: { name: true } },
                        term: { select: { name: true } },
                        publishedAt: true,
                    },
                },
            },
            orderBy: { publishedResult: { publishedAt: "desc" } },
        });

        return rows.map((r) => ({
            subject: r.publishedResult.subject.name,
            session: r.publishedResult.academicSession.name,
            term: r.publishedResult.term?.name ?? null,
            caTotal: r.caTotal,
            examTotal: r.examTotal,
            total: r.total,
            grade: r.grade,
            remark: r.remark,
            position: r.position,
            publishedAt: r.publishedResult.publishedAt,
        }));
    }

    async getChildAttendance(parentId: number, studentId: number, startDate?: string, endDate?: string) {
        await this.assertOwnsChild(parentId, studentId);

        const end = endDate ? new Date(`${endDate}T23:59:59.999Z`) : new Date();
        const start = startDate ? new Date(`${startDate}T00:00:00.000Z`) : new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);

        const records = await prisma.attendance.findMany({
            where: { studentId, date: { gte: start, lte: end } },
            orderBy: { date: "desc" },
            select: { date: true, status: true },
        });

        const present = records.filter((r) => r.status === "present").length;
        const absent = records.filter((r) => r.status === "absent").length;
        const late = records.filter((r) => r.status === "late").length;
        const total = records.length;

        return {
            records: records.map((r) => ({ date: r.date.toISOString().slice(0, 10), status: r.status })),
            summary: {
                present,
                absent,
                late,
                attendanceRate: total > 0 ? Math.round(((present + late) / total) * 100) : 0,
            },
        };
    }

    async getChildFees(parentId: number, studentId: number) {
        await this.assertOwnsChild(parentId, studentId);

        const fees = await prisma.studentFee.findMany({
            where: { studentId },
            include: {
                feeStructure: { select: { term: true, session: true, title: true, dueDate: true, items: { select: { name: true, amount: true } } } },
                payments: { orderBy: { paymentDate: "desc" } },
            },
            orderBy: { createdAt: "desc" },
        });

        return fees.map((f) => {
            // A pending or rejected declaration must never be reported as the
            // "last payment" — only a school-confirmed one actually happened.
            const latestConfirmed = f.payments.find((p) => p.status === "success");

            return {
                id: f.id,
                title: f.feeStructure.title,
                dueDate: f.feeStructure.dueDate,
                term: f.feeStructure.term,
                session: f.feeStructure.session,
                items: f.feeStructure.items,
                totalFee: f.totalFee,
                amountPaid: f.amountPaid,
                outstanding: f.totalFee - f.amountPaid,
                status: f.status,
                lastPaymentDate: latestConfirmed?.paymentDate ?? null,
                payments: f.payments.map((p) => ({
                    id: p.id,
                    amount: p.amount,
                    paymentMethod: p.paymentMethod,
                    paymentDate: p.paymentDate,
                    receiptNo: p.receiptNo,
                    status: p.status as "pending" | "success" | "failed",
                })),
            };
        });
    }

    /** Active bank accounts the child's school accepts fee payments into. */
    async getBankAccounts(parentId: number, studentId: number) {
        const student = await this.assertOwnsChild(parentId, studentId);

        return prisma.schoolBankAccount.findMany({
            where: { schoolId: student.schoolId, isActive: true },
            orderBy: { createdAt: "asc" },
        });
    }

    /**
     * Declares that a bank transfer has been made for this fee — replaces
     * the old Flutterwave-charge flow entirely. Creates a "pending" Payment
     * an admin must approve after checking their own bank statement; never
     * touches StudentFee.amountPaid itself, exactly like the old
     * Flutterwave-pending state never did until the webhook confirmed it.
     */
    async declarePayment(parentId: number, studentId: number, studentFeeId: number, bankAccountId: number, amount: number) {
        const student = await this.assertOwnsChild(parentId, studentId);
        // A school that collects fees through the app has no bank transfer to declare.
        if ((await inAppFees.getSettings(student.schoolId)).mode === "in_app") {
            throw new AppError("This school collects fees through the app. Use Pay now instead.", 409);
        }

        if (!amount || amount <= 0) throw new AppError("Enter a valid amount", 400);

        const studentFee = await prisma.studentFee.findFirst({ where: { id: studentFeeId, studentId } });
        if (!studentFee) throw new AppError("Fee record not found", 404);

        const bankAccount = await prisma.schoolBankAccount.findFirst({
            where: { id: bankAccountId, schoolId: student.schoolId, isActive: true },
        });
        if (!bankAccount) throw new AppError("Bank account not found", 404);

        const receiptNo = await generateReceiptNo();

        const payment = await prisma.payment.create({
            data: {
                studentFeeId,
                amount,
                paymentMethod: "Bank Transfer",
                receiptNo,
                bankAccountId,
                status: "pending",
            },
        });

        return {
            id: payment.id,
            receiptNo: payment.receiptNo,
            amount: payment.amount,
            status: payment.status,
            bankAccount: {
                bankName: bankAccount.bankName,
                accountName: bankAccount.accountName,
                accountNumber: bankAccount.accountNumber,
            },
        };
    }

    /** How this child's school collects fees (direct transfer, or pay in the app) and the service charge rate. */
    async getFeeCollection(parentId: number, studentId: number) {
        const student = await this.assertOwnsChild(parentId, studentId);
        const { mode, ready, serviceChargePercent } = await inAppFees.getCollection(student.schoolId);
        return { mode, ready, serviceChargePercent };
    }

    /** Starts an in-app payment for one invoice; returns the hosted checkout to send the parent to. */
    async payOnline(parentId: number, studentId: number, studentFeeId: number, amount: number) {
        const student = await this.assertOwnsChild(parentId, studentId);
        const parent = await prisma.parent.findUnique({ where: { id: parentId }, select: { name: true, email: true, phone: true } });
        return inAppFees.startPayment({
            schoolId: student.schoolId, studentFeeId, studentId, amount, area: "parent",
            payer: { type: "parent", id: parentId, name: parent?.name, email: parent?.email, phone: parent?.phone },
        });
    }

    /** Where an online payment stands. Asks Flutterwave if the webhook has not told us yet. */
    async getFeePayment(parentId: number, reference: string) {
        const payment = await prisma.payment.findUnique({ where: { flwReference: reference }, include: { studentFee: { select: { studentId: true } } } });
        if (!payment || payment.channel !== "in_app") throw new AppError("Payment not found", 404);
        await this.assertOwnsChild(parentId, payment.studentFee.studentId);
        const outcome = await inAppFees.fulfil(reference);
        const p = outcome.payment ?? payment;
        return {
            status: outcome.status, amount: p.amount, serviceCharge: p.serviceCharge, chargedAmount: p.chargedAmount,
            receiptNo: p.receiptNo, studentFeeId: p.studentFeeId, studentId: payment.studentFee.studentId,
        };
    }

    /** Receipt for a child's fee, once an admin has approved a payment against it. */
    async getReceipt(parentId: number, studentId: number, studentFeeId: number) {
        await this.assertOwnsChild(parentId, studentId);

        const studentFee = await loadStudentFeeForReceipt(studentFeeId);
        if (!studentFee || studentFee.studentId !== studentId) throw new AppError("Fee record not found", 404);

        if (studentFee.status === "unpaid" || studentFee.payments.length === 0) {
            throw new AppError("No payment recorded for this fee yet", 400);
        }

        return buildReceiptData(studentFee);
    }

    async getAlerts(parentId: number, limit = 20) {
        const alerts = await prisma.parentAlert.findMany({
            where: { parentId },
            include: { student: { select: { name: true, surname: true } } },
            orderBy: { createdAt: "desc" },
            take: limit,
        });

        return alerts.map((a) => ({
            id: a.id,
            studentId: a.studentId,
            studentName: `${a.student.name} ${a.student.surname}`,
            type: a.type,
            message: a.message,
            isRead: a.isRead,
            createdAt: a.createdAt,
        }));
    }

    async markAlertRead(parentId: number, alertId: number) {
        const alert = await prisma.parentAlert.findFirst({ where: { id: alertId, parentId } });
        if (!alert) throw new AppError("Alert not found", 404);

        await prisma.parentAlert.update({ where: { id: alertId }, data: { isRead: true } });
        return { id: alertId, isRead: true };
    }

    /**
     * Self-service password change — lets a parent replace the
     * admin-generated password (from Parent Credentials) with one they'll
     * actually remember, without needing the admin to reset it again.
     */
    async changePassword(parentId: number, currentPassword: string, newPassword: string) {
        const parent = await prisma.parent.findUnique({ where: { id: parentId } });
        if (!parent) throw new AppError("Parent not found", 404);

        const matches = await bcrypt.compare(currentPassword || "", parent.password);
        if (!matches) throw new AppError("Current password is incorrect", 401);

        if (!newPassword || newPassword.length < 6) {
            throw new AppError("New password must be at least 6 characters", 400);
        }

        const hashed = await bcrypt.hash(newPassword, 10);
        // The parent chose their own password — the school-issued one no longer
        // applies, so stop showing it to admins.
        await prisma.parent.update({ where: { id: parentId }, data: { password: hashed, generatedPassword: null } });
    }
}
