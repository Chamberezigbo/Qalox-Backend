// The pictures of a lesson note's diagrams: stored under the note's own folder, linked fresh on every read,
// deleted without one failure stopping the rest, and drawn by the AI from the diagram's own words.
jest.mock("../config/logger", () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockR2: any = { uploadObject: jest.fn(), getPresignedUrl: jest.fn(), deleteObject: jest.fn() };
jest.mock("../Services/R2Service", () => mockR2);

// A module, so its names stay its own.
export {};

const sharp = require("sharp");
const Pictures = require("../Services/LessonNoteDiagramService");
const ExamPaperAi = require("../Services/ExamPaperAiService");

const png = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "#ffffff" } }).png().toBuffer();

beforeEach(() => {
  jest.resetAllMocks();
  mockR2.uploadObject.mockResolvedValue(undefined);
  mockR2.deleteObject.mockResolvedValue(undefined);
});

describe("storePicture", () => {
  it("keeps the picture as a PNG under the note's own folder, and returns its key", async () => {
    const key = await Pictures.storePicture(7, 9, await png(40, 30));

    expect(key).toMatch(/^lesson-notes\/7\/9\/diagrams\/[a-f0-9]{16}\.png$/);
    const call = mockR2.uploadObject.mock.calls[0][0];
    expect(call).toMatchObject({ key, contentType: "image/png" });
    expect((await sharp(call.buffer).metadata()).format).toBe("png");
  });

  it("shrinks a big picture to fit 1600 pixels, and never enlarges a small one", async () => {
    await Pictures.storePicture(7, 9, await png(4000, 2000));
    const big = await sharp(mockR2.uploadObject.mock.calls[0][0].buffer).metadata();
    expect([big.width, big.height]).toEqual([1600, 800]);

    await Pictures.storePicture(7, 9, await png(50, 50));
    const small = await sharp(mockR2.uploadObject.mock.calls[1][0].buffer).metadata();
    expect([small.width, small.height]).toEqual([50, 50]);
  });

  it("refuses a file that is not a picture, and stores nothing", async () => {
    await expect(Pictures.storePicture(7, 9, Buffer.from("this is not an image"))).rejects.toThrow();
    expect(mockR2.uploadObject).not.toHaveBeenCalled();
  });
});

describe("linksFor", () => {
  it("makes one fresh link per key, asking once for a key named twice", async () => {
    mockR2.getPresignedUrl.mockImplementation(async (key: string) => `https://files/${key}`);
    const out = await Pictures.linksFor(["a.png", "b.png", "a.png"]);
    expect(out).toEqual({ "a.png": "https://files/a.png", "b.png": "https://files/b.png" });
    expect(mockR2.getPresignedUrl).toHaveBeenCalledTimes(2);
  });

  it("leaves out a picture whose link cannot be made, instead of failing the page", async () => {
    mockR2.getPresignedUrl.mockImplementation(async (key: string) => {
      if (key === "bad.png") throw new Error("storage down");
      return `https://files/${key}`;
    });
    expect(await Pictures.linksFor(["ok.png", "bad.png"])).toEqual({ "ok.png": "https://files/ok.png" });
    expect(await Pictures.linksFor([])).toEqual({});
  });
});

describe("deletePictures", () => {
  it("deletes every file even when one refuses", async () => {
    mockR2.deleteObject.mockImplementation(async (key: string) => {
      if (key === "bad.png") throw new Error("nope");
    });
    await expect(Pictures.deletePictures(["a.png", "bad.png", "c.png", "", null])).resolves.toBeUndefined();
    expect(mockR2.deleteObject.mock.calls.map((c: string[]) => c[0])).toEqual(["a.png", "bad.png", "c.png"]);
  });

  it("does nothing for no pictures", async () => {
    await Pictures.deletePictures(undefined);
    await Pictures.deletePictures([]);
    expect(mockR2.deleteObject).not.toHaveBeenCalled();
  });
});

describe("drawingPrompt", () => {
  it("builds the request from the diagram's title, description and exact labels", () => {
    const prompt = Pictures.drawingPrompt({ title: "Section of a leaf", whatToDraw: "A cut leaf showing its layers.", labels: ["Cuticle", "Palisade layer"] });
    expect(prompt).toContain("Title of the diagram: Section of a leaf.");
    expect(prompt).toContain("It shows: A cut leaf showing its layers.");
    expect(prompt).toContain("Label exactly these parts and no others, spelled exactly as written here: Cuticle; Palisade layer.");
    expect(prompt).toContain("scientifically accurate");
  });

  it("leaves out what the diagram does not have", () => {
    const prompt = Pictures.drawingPrompt({ title: "", whatToDraw: "", labels: [] });
    expect(prompt).not.toContain("Title of the diagram");
    expect(prompt).not.toContain("Label exactly");
  });
});

describe("drawPicture", () => {
  it("asks the image model in the look meant for a lesson, not an exam paper", async () => {
    process.env.GEMINI_API_KEY = "test";
    (global as any).fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { data: Buffer.from("pic").toString("base64"), mimeType: "image/png" } }] } }] }),
    }));

    const out = await Pictures.drawPicture({ title: "A leaf", whatToDraw: "", labels: ["Stoma"] });

    expect(out.buffer.toString()).toBe("pic");
    const sent = JSON.parse((global as any).fetch.mock.calls[0][1].body).contents[0].parts[0].text;
    expect(sent).toContain("for a school lesson");
    expect(sent).not.toContain("exam paper");
    expect(sent).toContain("Label exactly these parts");
  });

  it("still draws an exam paper's picture in the exam paper's look", async () => {
    process.env.GEMINI_API_KEY = "test";
    (global as any).fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { data: "AAAA", mimeType: "image/png" } }] } }] }),
    }));

    await ExamPaperAi.generateImage("The water cycle");

    expect(JSON.parse((global as any).fetch.mock.calls[0][1].body).contents[0].parts[0].text).toContain("for an exam paper");
  });

  it("says plainly when drawing is not switched on for the AI account", async () => {
    process.env.GEMINI_API_KEY = "test";
    (global as any).fetch = jest.fn(async () => ({
      ok: false,
      status: 429,
      json: async () => ({ error: { message: "Quota exceeded ... limit: 0, model: gemini-2.5-flash-image" } }),
    }));

    await expect(Pictures.drawPicture({ title: "A leaf", whatToDraw: "", labels: [] })).rejects.toThrow("not switched on");
  });
});
