import { Response, NextFunction } from "express";
import { Request } from "express";
import { ParentAuthService } from "../../Services/auth/ParentAuthService";
import { ParentRequest } from "../../middleware/parentMiddleware";

export class ParentAuthController {
    private service = new ParentAuthService();

    login = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { phone, password } = req.body;
            if (typeof phone !== "string" || !phone.trim() || typeof password !== "string" || !password) {
                return res.status(400).json({ success: false, message: "phone and password are required" });
            }

            const result = await this.service.login({ phone, password }, req);
            res.status(200).json({ success: true, message: "Login successful", data: result });
        } catch (err) {
            next(err);
        }
    };

    linkChild = async (req: ParentRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.parentId) return res.status(401).json({ success: false, message: "Unauthorized" });

            const { admissionNo, contact } = req.body;
            if (!admissionNo || !contact) {
                return res.status(400).json({ success: false, message: "admissionNo and contact are required" });
            }

            const result = await this.service.linkChild({ parentId: req.parentId, admissionNo, contact });
            res.status(200).json({ success: true, message: "Child linked successfully", data: result });
        } catch (err) {
            next(err);
        }
    };
}
