const express = require("express");
const Joi = require("joi");
const { PrismaClient } = require("@prisma/client");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");

const auth = require("../middleware/authLogin");
const router = express.Router();
const prisma = new PrismaClient();

const { StudentAuthController } = require("../controller/auth/StudentAuthController");
const notificationController = require("../controller/NotificationController");
const chatController = require("../controller/ChatController");
const uploadChat = require("../middleware/uploadChat");
const { studentAuthMiddleware } = require("../middleware/studentMiddleware");
const pushController = require("../controller/PushController");
const pushSchemas = require("../schemas/pushSchemas");
const validate = require("../middleware/validator");

const studentAuthController = new StudentAuthController();

// Public route — no auth needed to log in
router.post("/login", studentAuthController.login);


//Environment variables for Jwt
const JWT_SECRET = process.env.JWT_SECRET;

//validation Schema//
const studentSchema = Joi.object({
  school_id: Joi.number().required(),
  campus_id: Joi.number().required().optional(),
  class_id: Joi.number().required(),
  name: Joi.string().max(255).required(),
  email: Joi.string().email().optional(),
  phoneNumber: Joi.string().max(50).optional(),
});

router.use(auth);

// Notification bell. studentAuthMiddleware is on every route on purpose: the file-wide sign-in above
// accepts a token of ANY role, and these routes read the student id that this middleware takes from the token.
router.get("/notifications", studentAuthMiddleware, notificationController.student.list);
router.patch("/notifications/:id/read", studentAuthMiddleware, notificationController.student.markRead);
router.patch("/notifications/read-all", studentAuthMiddleware, notificationController.student.markAllRead);

// Chat with the teachers of their own class
router.get("/chat/contacts", studentAuthMiddleware, chatController.student.contacts);
router.get("/chat/conversations", studentAuthMiddleware, chatController.student.conversations);
router.get("/chat/unread", studentAuthMiddleware, chatController.student.unread);
router.post("/chat/conversations", studentAuthMiddleware, chatController.student.open);
router.get("/chat/conversations/:id/messages", studentAuthMiddleware, chatController.student.messages);
router.post("/chat/conversations/:id/messages", studentAuthMiddleware, uploadChat.single("file"), chatController.student.send);
router.patch("/chat/conversations/:id/read", studentAuthMiddleware, chatController.student.read);

// Pop-up alerts on this phone or computer (Web Push). studentAuthMiddleware is on every route on purpose:
// the file-wide auth above accepts a token of ANY role, and these routes read the student id from the token.
router.get("/push/config", studentAuthMiddleware, pushController.student.config);
router.post("/push/subscribe", studentAuthMiddleware, validate(pushSchemas.subscribeSchema), pushController.student.subscribe);
router.post("/push/unsubscribe", studentAuthMiddleware, validate(pushSchemas.unsubscribeSchema), pushController.student.unsubscribe);
router.post("/push/test", studentAuthMiddleware, pushController.student.test);

router.post("/create", async (req, res, next) => {
  const { error } = studentSchema.validate(req.body);
  if (error) {
    return res.status(400).json({ message: error.details[0].message });
  }

  const { school_id, campus_id, name, email, phoneNumber, class_id } = req.body;

  try {
    const newStudent = await prisma.student.create({
      data: {
        school: {
          connect: { id: school_id }, // Link to existing school
        },
        campus: campus_id ? { connect: { id: campus_id } } : undefined, // Optional campus
        name,
        email,
        phoneNumber,
        class: {
          connect: { id: class_id },
        },
      },
    });
    res
      .status(201)
      .json({ message: "Student created successfully", newStudent });
  } catch (err) {
    next(err);
  }
});

// Route to get all students for a school//
router.get("/students", async (req, res, next) => {
  const schoolId = req.query.school_id || req.user.schoolId; // Use query param or user's schoolId
  if (!schoolId) {
    return res
      .status(400)
      .json({ message: "School ID is required to fetch classes." });
  }
  try {
    const students = await prisma.class.findMany({
      where: { schoolId: parseInt(schoolId) },
      include: {
        school: true,
        campus: true,
        teacher: true,
      },
    });

    if (!students.length) {
      return res
        .status(404)
        .json({ message: "No students found for the specified school." });
    }

    res
      .status(200)
      .json({ message: "Students fetched successfully", data: { students } });
  } catch (err) {
    next(err);
  }
});

/* ROUTE: Update a class (only school_admin and super_admin) */

module.exports = router;
