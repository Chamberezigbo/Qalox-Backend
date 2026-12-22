// src/controllers/teacher/TeacherAnalyticsController.ts
import { Response, NextFunction } from "express";
import { TeacherRequest } from "../../middleware/teacherMiddleware";
import {
    TeacherAnalyticsService,
    AnalyticsScope,
    NOT_ASSIGNED,
    NOT_YOUR_SUBJECT,
} from "../../Services/teacher/TeacherAnalyticsService";

/** A query value as a whole number above zero, or null when it is anything else. */
const positiveInt = (value: unknown) => {
    const n = Number(value);
    return typeof value === "string" && value.trim() !== "" && Number.isInteger(n) && n > 0 ? n : null;
};

/** The most students one list may ask for. */
const MAX_LIMIT = 50;

export class TeacherAnalyticsController {
    private service = new TeacherAnalyticsService();

    private handleError(err: unknown, res: Response, next: NextFunction) {
        // Both mean "this is not yours to look at", which is a 403 and not a server fault.
        if (err instanceof Error && (err.message === NOT_ASSIGNED || err.message === NOT_YOUR_SUBJECT)) {
            return res.status(403).json({ success: false, message: err.message });
        }
        next(err);
    }

    /**
     * Who is asking, and about which class and subject. Every endpoint takes the same three, so
     * they are read in one place. Answers the request itself and returns null when one is wrong.
     *
     * classId is required. subjectId is optional: without it the figures cover every subject the
     * teacher teaches in the class.
     */
    private readScope(req: TeacherRequest, res: Response): AnalyticsScope | null {
        if (!req.staffId) {
            res.status(401).json({ success: false, message: "Unauthorized" });
            return null;
        }

        const classId = positiveInt(req.query.classId);
        if (classId === null) {
            res.status(400).json({ success: false, message: "classId is required" });
            return null;
        }

        const { subjectId } = req.query;
        if (subjectId === undefined || subjectId === "") return { staffId: req.staffId, classId };

        const subject = positiveInt(subjectId);
        if (subject === null) {
            res.status(400).json({ success: false, message: "subjectId must be a number" });
            return null;
        }
        return { staffId: req.staffId, classId, subjectId: subject };
    }

    private readLimit(req: TeacherRequest) {
        const limit = positiveInt(req.query.limit);
        return limit === null ? undefined : Math.min(limit, MAX_LIMIT);
    }

    getOverview = async (req: TeacherRequest, res: Response, next: NextFunction) => {
        try {
            const scope = this.readScope(req, res);
            if (!scope) return;

            const data = await this.service.getOverview(scope);
            res.json({ success: true, data });
        } catch (err) {
            this.handleError(err, res, next);
        }
    };

    getBestStudents = async (req: TeacherRequest, res: Response, next: NextFunction) => {
        try {
            const scope = this.readScope(req, res);
            if (!scope) return;

            const data = await this.service.getBestStudents({ ...scope, limit: this.readLimit(req) });
            res.json({ success: true, data });
        } catch (err) {
            this.handleError(err, res, next);
        }
    };

    getWeakStudents = async (req: TeacherRequest, res: Response, next: NextFunction) => {
        try {
            const scope = this.readScope(req, res);
            if (!scope) return;

            const data = await this.service.getWeakStudents({ ...scope, limit: this.readLimit(req) });
            res.json({ success: true, data });
        } catch (err) {
            this.handleError(err, res, next);
        }
    };

    getSubjectFailureRates = async (req: TeacherRequest, res: Response, next: NextFunction) => {
        try {
            const scope = this.readScope(req, res);
            if (!scope) return;

            const data = await this.service.getSubjectFailureRates(scope);
            res.json({ success: true, data });
        } catch (err) {
            this.handleError(err, res, next);
        }
    };
}
