import { Response, NextFunction, Request } from "express";
import { AdminParentService } from "../../Services/admin/AdminParentService";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const campusScope = require("../../util/campusScope");

interface AdminRequest extends Request {
    schoolId?: number;
    /** Set by the auth middleware — the signed-in admin, used for audit logging. */
    user?: { id?: number };
}

export class AdminParentController {
    private service = new AdminParentService();

    create = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const { name, email, phone, registrationNumbers } = req.body;
            const data = await this.service.createOrLinkParent({
                schoolId: req.schoolId,
                name,
                email,
                phone,
                registrationNumbers,
                studentScope: campusScope.studentWhere(req),
            });

            return res.status(201).json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };

    bulkCreate = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const { parents } = req.body;
            const data = await this.service.bulkCreateParents(req.schoolId, parents, campusScope.studentWhere(req));

            return res.status(201).json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };

    bulkChildrenPreview = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const { rows } = req.body;
            const data = await this.service.bulkChildrenUpload(req.schoolId, rows, campusScope.studentWhere(req), false);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };

    bulkChildrenCommit = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const { rows } = req.body;
            const data = await this.service.bulkChildrenUpload(req.schoolId, rows, campusScope.studentWhere(req), true);
            return res.status(201).json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };

    linkChildOverride = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const { registrationNumber, uploadedName, row } = req.body;
            const data = await this.service.linkChildOverride(
                req.schoolId,
                Number(req.params.id),
                { registrationNumber, uploadedName, row },
                campusScope.studentWhere(req),
                req.user?.id
            );
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };

    update = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const { name, email, phone } = req.body;
            const data = await this.service.updateParent(req.schoolId, Number(req.params.id), { name, email, phone }, campusScope.studentWhere(req));

            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };

    linkChildren = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const { registrationNumbers } = req.body;
            const data = await this.service.linkChildren(req.schoolId, Number(req.params.id), registrationNumbers, campusScope.studentWhere(req));

            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };

    unlinkChild = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const data = await this.service.unlinkChild(req.schoolId, Number(req.params.id), Number(req.params.studentId), campusScope.studentWhere(req));

            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };

    list = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const { page, pageSize, search, shared } = req.query;
            const data = await this.service.list(req.schoolId, campusScope.studentWhere(req), {
                page: page !== undefined ? Number(page) : undefined,
                pageSize: pageSize !== undefined ? Number(pageSize) : undefined,
                search: typeof search === "string" ? search : undefined,
                shared: typeof shared === "string" ? shared : undefined,
            });
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };

    resetPassword = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const data = await this.service.resetPassword(req.schoolId, Number(req.params.id), campusScope.studentWhere(req));
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };

    markShared = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const { channel } = req.body;
            const data = await this.service.markShared(
                req.schoolId,
                Number(req.params.id),
                String(channel ?? ""),
                campusScope.studentWhere(req),
            );
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };

    bulkResetPasswords = async (req: AdminRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.schoolId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const { parentIds, all } = req.body;
            const data = await this.service.bulkResetPasswords(
                req.schoolId,
                { parentIds, all: all === true },
                campusScope.studentWhere(req),
            );
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    };
}
