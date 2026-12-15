jest.mock("../util/prisma", () => ({
  academicTerm: { findFirst: jest.fn() },
  student: { findMany: jest.fn() },
  gradingSchemeClass: { findUnique: jest.fn() },
  subject: { findMany: jest.fn() },
}));

import prisma from "../util/prisma";
import { AssessmentService } from "../Services/AssessmentService";

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

describe("broadsheet scored-subject filtering", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.academicTerm.findFirst.mockResolvedValue({ id: 3 });
    db.student.findMany.mockResolvedValue([
      { id: 1, surname: "A", name: "One", otherNames: null, registrationNumber: "R1" },
      { id: 2, surname: "B", name: "Two", otherNames: null, registrationNumber: "R2" },
    ]);
    db.gradingSchemeClass.findUnique.mockResolvedValue({
      scheme: {
        grades: [{ minScore: 0, maxScore: 100, grade: "A", remark: "Good" }],
        usePosition: false,
      },
    });
    db.subject.findMany.mockResolvedValue([
      {
        id: 10,
        name: "Mathematics",
        continuousAssessments: [{ caResults: [{ studentId: 1, score: 0 }] }],
        exams: [],
      },
      { id: 11, name: "Art", continuousAssessments: [], exams: [] },
      {
        id: 12,
        name: "French",
        continuousAssessments: [{ caResults: [{ studentId: 99, score: 80 }] }],
        exams: [],
      },
    ]);
  });

  it("keeps a subject with a recorded zero, but omits unscored and out-of-group subjects", async () => {
    const sheet = await new AssessmentService().computeBroadsheet({
      classId: 9,
      schoolId: 5,
      academicSessionId: 2,
      subjectIds: [10, 11, 12],
      classGroupId: 4,
      termId: 3,
    });

    expect(sheet.subjectIds).toEqual([10]);
    expect(sheet.subjects).toEqual(["Mathematics"]);
    expect(sheet.rows).toHaveLength(2);
    expect(sheet.rows[0].scores.Mathematics.subjectTotal).toBe(0);
    expect(sheet.rows[1].scores.Mathematics.subjectTotal).toBe(0);
    expect(db.subject.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          continuousAssessments: expect.objectContaining({
            select: expect.objectContaining({
              caResults: expect.objectContaining({ where: expect.objectContaining({ studentId: { in: [1, 2] } }) }),
            }),
          }),
        }),
      })
    );
  });
});
