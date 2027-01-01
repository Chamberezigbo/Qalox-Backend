const express = require("express");

const { TeacherAuthController } = require("../controller/auth/TeacherAuthController");
const { TeacherOverviewController } = require("../controller/teacher/TeacherOverviewController");
const { TeacherController } = require("../controller/teacher/TeacherController");
const { AttendanceController } = require("../controller/teacher/AttendanceController");
const { TeacherAnalyticsController } = require("../controller/teacher/TeacherAnalyticsController");
const { AssignmentController } = require("../controller/teacher/AssignmentController");
const { ExamTimetableController } = require("../controller/teacher/ExamTimetableController");
const { teacherAuthMiddleware } = require("../middleware/teacherMiddleware");
const examPaperChatController = require("../controller/teacher/ExamPaperChatController");
const uploadExamPaperImages = require("../middleware/uploadExamPaperImages");
const uploadAssignment = require("../middleware/uploadAssignment");
const uploadSchemeOfWork = require("../middleware/uploadSchemeOfWork");
const notificationController = require("../controller/NotificationController");
const chatController = require("../controller/ChatController");
const uploadChat = require("../middleware/uploadChat");
const pushController = require("../controller/PushController");
const pushSchemas = require("../schemas/pushSchemas");
const validate = require("../middleware/validator");


const router = express.Router();

const teacherAuthController = new TeacherAuthController();
const teacherOverviewController = new TeacherOverviewController();
const teacherController = new TeacherController();
const attendanceController = new AttendanceController();
const teacherAnalyticsController = new TeacherAnalyticsController();
const assignmentController = new AssignmentController();
const lessonNoteController = require("../controller/teacher/LessonNoteController");
const lessonNoteChatController = require("../controller/teacher/LessonNoteChatController");
const testController = require("../controller/teacher/TestController");
const classResultController = require("../controller/teacher/ClassResultController");
const teacherSchemeOfWorkController = require("../controller/teacher/SchemeOfWorkController");
const examTimetableController = new ExamTimetableController();

router.post("/login", teacherAuthController.login);
const staffAttendanceController = require("../controller/StaffAttendanceController");
router.get("/staff-attendance/today", teacherAuthMiddleware, staffAttendanceController.staff.today);
router.get("/staff-attendance/history", teacherAuthMiddleware, staffAttendanceController.staff.history);
router.post("/staff-attendance/clock", teacherAuthMiddleware, staffAttendanceController.staff.clock);
router.get("/overview", teacherAuthMiddleware, teacherOverviewController.getOverview);
router.get("/exams/upcoming", teacherAuthMiddleware, examTimetableController.getUpcomingExams);

// Notification bell
router.get("/notifications", teacherAuthMiddleware, notificationController.teacher.list);
router.patch("/notifications/:id/read", teacherAuthMiddleware, notificationController.teacher.markRead);
router.patch("/notifications/read-all", teacherAuthMiddleware, notificationController.teacher.markAllRead);

// Chat with colleagues and the students they teach
router.get("/chat/contacts", teacherAuthMiddleware, chatController.teacher.contacts);
router.get("/chat/conversations", teacherAuthMiddleware, chatController.teacher.conversations);
router.get("/chat/unread", teacherAuthMiddleware, chatController.teacher.unread);
router.post("/chat/conversations", teacherAuthMiddleware, chatController.teacher.open);
router.get("/chat/conversations/:id/messages", teacherAuthMiddleware, chatController.teacher.messages);
router.post("/chat/conversations/:id/messages", teacherAuthMiddleware, uploadChat.single("file"), chatController.teacher.send);
router.patch("/chat/conversations/:id/read", teacherAuthMiddleware, chatController.teacher.read);

// Pop-up alerts on this phone or computer (Web Push)
router.get("/push/config", teacherAuthMiddleware, pushController.teacher.config);
router.post("/push/subscribe", teacherAuthMiddleware, validate(pushSchemas.subscribeSchema), pushController.teacher.subscribe);
router.post("/push/unsubscribe", teacherAuthMiddleware, validate(pushSchemas.unsubscribeSchema), pushController.teacher.unsubscribe);
router.post("/push/test", teacherAuthMiddleware, pushController.teacher.test);

// Get students assigned to teacher
router.get("/my-students", teacherAuthMiddleware, teacherController.getStudentsForGrading);

// new: write/edit scores
router.post("/scores/ca", teacherAuthMiddleware, teacherController.upsertCAScores);
router.post("/scores/exam", teacherAuthMiddleware, teacherController.upsertExamScores);

// new: computed result sheet
router.get("/results", teacherAuthMiddleware, teacherController.getComputedResults);

// NOTE: Grading scheme creation/management has been moved to admin-only endpoints (POST /admin/grading/create)
// Teachers can view results using existing schemes but cannot create/modify grading schemes
// Subjects this teacher teaches in one class. Declared before the
// /subjects/:subjectId/* routes; Express matches the exact path first either
// way, but keeping them together makes the pair obvious.
router.get("/subjects", teacherAuthMiddleware, teacherController.getSubjectsForClass);
router.get("/subjects/:subjectId/cas", teacherAuthMiddleware, teacherController.getSubjectCAs);
router.get("/subjects/:subjectId/exams", teacherAuthMiddleware, teacherController.getSubjectExams);


// Broadsheet
router.get("/broadsheet", teacherAuthMiddleware, teacherController.getTeacherBroadsheet);

// Teacher submits results for admin review (locks scores)
router.post("/results/submit", teacherAuthMiddleware, teacherController.submitResults);
// Every subject the teacher is assigned in one class, in a single request.
router.post("/results/submit-all", teacherAuthMiddleware, teacherController.submitAllResults);
// Who a subject teacher can send a class's results to (the class teacher is flagged).
router.get("/results/recipients", teacherAuthMiddleware, teacherController.getResultRecipients);
router.get("/results/my-submissions", teacherAuthMiddleware, teacherController.getMySubmissions);

// Class teacher: review subject submissions, compile the class, send it to the admin.
router.get("/class-results/classes", teacherAuthMiddleware, classResultController.myClasses);
router.get("/class-results", teacherAuthMiddleware, classResultController.overview);
router.get("/class-results/subject-scores", teacherAuthMiddleware, classResultController.subjectScores);
router.get("/class-results/broadsheet", teacherAuthMiddleware, classResultController.broadsheet);
router.get("/class-results/report-cards.pdf", teacherAuthMiddleware, classResultController.reportCardsPdf);
router.get("/class-results/broadsheet.pdf", teacherAuthMiddleware, classResultController.broadsheetPdf);
router.get("/class-results/students/:studentId/report-card", teacherAuthMiddleware, classResultController.studentReportCard);
router.post("/class-results/submissions/:id/accept", teacherAuthMiddleware, classResultController.accept);
router.post("/class-results/submissions/:id/return", teacherAuthMiddleware, classResultController.returnSubmission);
router.post("/class-results/submit", teacherAuthMiddleware, classResultController.submit);
router.get("/class-results/remarks", teacherAuthMiddleware, classResultController.remarks);
router.put("/class-results/remarks", teacherAuthMiddleware, classResultController.saveRemarks);

router.get("/active-term", teacherAuthMiddleware, teacherController.getActiveTerm);

// New teacher data endpoints
router.get("/classes", teacherAuthMiddleware, teacherController.getMyClasses);
router.get("/campuses", teacherAuthMiddleware, teacherController.getMyCampus);
router.get("/class-groups", teacherAuthMiddleware, teacherController.getMyClassGroups);
router.get("/sessions", teacherAuthMiddleware, teacherController.getActiveSession);
router.get("/sessions-with-terms", teacherAuthMiddleware, teacherController.getSessionsWithTerms);
router.get("/students", teacherAuthMiddleware, teacherController.getStudents);
router.get("/students-with-scores", teacherAuthMiddleware, teacherController.getStudentsWithScores);
router.get("/my-subjects", teacherAuthMiddleware, teacherController.getTeacherSubjects);
router.get("/profile", teacherAuthMiddleware, teacherController.getTeacherDetails);
router.get("/school/branding", teacherAuthMiddleware, teacherController.getSchoolBranding);

// Assignment Board
router.post("/assignments", teacherAuthMiddleware, uploadAssignment.single("attachment"), assignmentController.create);
router.get("/assignments", teacherAuthMiddleware, assignmentController.list);
router.patch("/assignments/:id", teacherAuthMiddleware, uploadAssignment.single("attachment"), assignmentController.update);
router.delete("/assignments/:id", teacherAuthMiddleware, assignmentController.remove);

// AI Lesson Notes. Generation is async — /generate returns a jobId the client
// polls, because a Gemini call takes far longer than a request should hold open.
// Scheme of Work — teachers upload for classes they teach; admins still have
// their own school-wide routes under /api/admin/scheme-of-work. Accepts one
// PDF or up to 10 page photos per upload (see uploadSchemeOfWork).
router.post("/scheme-of-work", teacherAuthMiddleware, uploadSchemeOfWork.array("files"), teacherSchemeOfWorkController.uploadSchemeOfWork);
router.get("/scheme-of-work", teacherAuthMiddleware, teacherSchemeOfWorkController.listSchemesOfWork);
router.get("/scheme-of-work/:id", teacherAuthMiddleware, teacherSchemeOfWorkController.getSchemeOfWork);
router.delete("/scheme-of-work/:id", teacherAuthMiddleware, teacherSchemeOfWorkController.deleteSchemeOfWork);

// Chat about how a note should be written, then generate and refine it. Registered
// before /lesson-notes/:id so "chats" is never read as a note id.
router.post("/lesson-notes/chats", teacherAuthMiddleware, lessonNoteChatController.startChat);
router.get("/lesson-notes/chats/:id", teacherAuthMiddleware, lessonNoteChatController.getChat);
router.post("/lesson-notes/chats/:id/messages", teacherAuthMiddleware, lessonNoteChatController.sendMessage);
router.post("/lesson-notes/chats/:id/generate", teacherAuthMiddleware, lessonNoteChatController.generateFromChat);
router.post("/lesson-notes/chats/:id/refine", teacherAuthMiddleware, lessonNoteChatController.refineNote);

// Exam papers: chat with the AI to build a printable paper (objective + theory, images, PDF).
router.post("/exam-papers", teacherAuthMiddleware, examPaperChatController.start);
router.get("/exam-papers", teacherAuthMiddleware, examPaperChatController.list);
router.get("/exam-papers/:id", teacherAuthMiddleware, examPaperChatController.get);
router.delete("/exam-papers/:id", teacherAuthMiddleware, examPaperChatController.remove);
router.post("/exam-papers/:id/messages", teacherAuthMiddleware, uploadExamPaperImages.images("images"), examPaperChatController.sendMessage);
router.patch("/exam-papers/:id/paper", teacherAuthMiddleware, examPaperChatController.savePaper);
router.post("/exam-papers/:id/images", teacherAuthMiddleware, uploadExamPaperImages.single("image"), examPaperChatController.uploadImage);
router.get("/exam-papers/:id/paper.pdf", teacherAuthMiddleware, examPaperChatController.pdf);
router.get("/exam-papers/:id/paper.docx", teacherAuthMiddleware, examPaperChatController.docx);
router.post("/exam-papers/:id/config/check", teacherAuthMiddleware, examPaperChatController.checkConfig);
router.post("/exam-papers/:id/generate", teacherAuthMiddleware, examPaperChatController.generate);
router.get("/exam-papers/:id/marking-scheme.pdf", teacherAuthMiddleware, examPaperChatController.markingSchemePdf);
router.get("/exam-papers/:id/marking-scheme.docx", teacherAuthMiddleware, examPaperChatController.markingSchemeDocx);

// Multiple-choice tests: generate, review, edit, publish.
router.post("/tests/generate", teacherAuthMiddleware, testController.generate);
router.get("/tests", teacherAuthMiddleware, testController.list);
router.get("/tests/:id", teacherAuthMiddleware, testController.get);
router.patch("/tests/:id", teacherAuthMiddleware, testController.update);
router.delete("/tests/:id", teacherAuthMiddleware, testController.remove);
router.post("/tests/:id/questions", teacherAuthMiddleware, testController.addQuestion);
router.patch("/tests/:id/questions/:questionId", teacherAuthMiddleware, testController.updateQuestion);
router.delete("/tests/:id/questions/:questionId", teacherAuthMiddleware, testController.deleteQuestion);
router.post("/tests/:id/publish", teacherAuthMiddleware, testController.publish);
router.post("/tests/:id/close", teacherAuthMiddleware, testController.close);
router.post("/tests/:id/reopen", teacherAuthMiddleware, testController.reopen);
router.get("/tests/:id/results", teacherAuthMiddleware, testController.results);

router.post("/lesson-notes/generate", teacherAuthMiddleware, lessonNoteController.generateLessonNote);
router.get("/lesson-notes/generate/:jobId", teacherAuthMiddleware, lessonNoteController.getGenerationStatus);
router.get("/lesson-notes", teacherAuthMiddleware, lessonNoteController.listLessonNotes);
router.get("/lesson-notes/:id", teacherAuthMiddleware, lessonNoteController.getLessonNote);
router.patch("/lesson-notes/:id", teacherAuthMiddleware, lessonNoteController.updateLessonNote);
router.post("/lesson-notes/:id/diagram-images", teacherAuthMiddleware, uploadExamPaperImages.single("image"), lessonNoteController.uploadDiagramImage);
router.post("/lesson-notes/:id/diagram-images/draw", teacherAuthMiddleware, lessonNoteController.drawDiagramImage);
router.get("/lesson-notes/:id/diagram-images/file", teacherAuthMiddleware, lessonNoteController.getDiagramImageFile);
router.delete("/lesson-notes/:id", teacherAuthMiddleware, lessonNoteController.deleteLessonNote);
router.get("/ai/credits", teacherAuthMiddleware, lessonNoteController.getAiCredits);

router.get("/ca", teacherAuthMiddleware, teacherController.getCAs);
router.get("/exam", teacherAuthMiddleware, teacherController.getExams);

// Attendance
router.post("/attendance/mark", teacherAuthMiddleware, attendanceController.markAttendance);
router.get("/attendance", teacherAuthMiddleware, attendanceController.getAttendance);
router.get("/attendance/report", teacherAuthMiddleware, attendanceController.getAttendanceReport);

// Performance Analytics
router.get("/analytics/overview", teacherAuthMiddleware, teacherAnalyticsController.getOverview);
router.get("/analytics/best-students", teacherAuthMiddleware, teacherAnalyticsController.getBestStudents);
router.get("/analytics/weak-students", teacherAuthMiddleware, teacherAnalyticsController.getWeakStudents);
router.get("/analytics/subject-failure-rates", teacherAuthMiddleware, teacherAnalyticsController.getSubjectFailureRates);


module.exports = router;
