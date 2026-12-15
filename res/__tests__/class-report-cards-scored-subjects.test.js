const mockStudentFindMany = jest.fn();
const mockComputeBroadsheet = jest.fn();
const mockGetStudentCompleteResult = jest.fn();

jest.mock("../util/prisma", () => ({
  student: { findMany: (...args) => mockStudentFindMany(...args) },
}));
jest.mock("../Services/AssessmentService", () => ({
  AssessmentService: jest.fn().mockImplementation(() => ({
    computeBroadsheet: (...args) => mockComputeBroadsheet(...args),
    getStudentCompleteResult: (...args) => mockGetStudentCompleteResult(...args),
  })),
}));

const { classReportCards } = require("../Services/ResultWorkflowService");

beforeEach(() => {
  jest.clearAllMocks();
  mockStudentFindMany.mockResolvedValue([{ id: 1 }, { id: 2 }]);
  mockComputeBroadsheet.mockResolvedValue({
    subjectIds: [10],
    rows: [
      { studentId: 1, grandTotal: 50 },
      { studentId: 2, grandTotal: 0 },
    ],
  });
  mockGetStudentCompleteResult.mockResolvedValue({ studentInformation: {} });
});

it("uses the filtered subjects from the broadsheet when building every card", async () => {
  await classReportCards({
    schoolId: 5,
    classId: 9,
    classGroupId: 4,
    sessionId: 2,
    termId: 3,
    subjectIds: [10, 11],
  });

  expect(mockGetStudentCompleteResult).toHaveBeenCalledTimes(2);
  expect(mockGetStudentCompleteResult).toHaveBeenCalledWith(
    expect.objectContaining({ studentId: 1, subjectIds: [10] })
  );
  expect(mockGetStudentCompleteResult).toHaveBeenCalledWith(
    expect.objectContaining({ studentId: 2, subjectIds: [10] })
  );
});
