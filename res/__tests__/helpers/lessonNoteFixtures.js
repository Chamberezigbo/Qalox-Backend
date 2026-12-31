/**
 * Shared sample data for the lesson note tests: a scheme of work, and the reply a
 * good AI would give for it. Built once here so every test starts from a note that
 * passes every check, and breaks exactly one thing at a time.
 */

const BIOLOGY_SCHEME = [
  "SCHEME OF WORK - BIOLOGY - SS 2 - FIRST TERM",
  "Week 4: Cell division - mitosis and meiosis",
  "Week 5: Photosynthesis - how green plants make food",
  "Week 6: Respiration - aerobic and anaerobic",
].join("\n");

const MATHS_SCHEME = [
  "SCHEME OF WORK - MATHEMATICS - JSS 2 - FIRST TERM",
  "Week 2: Number bases",
  "Week 3: Fractions - adding and subtracting unlike fractions",
  "Week 4: Decimals and percentages",
].join("\n");

const biologySteps = () => [
  {
    heading: "Meaning and raw materials (10 min)",
    explanation:
      "Photosynthesis is the process by which green plants make their own food using carbon dioxide and water in the presence of sunlight and chlorophyll. The word comes from two Greek words: photo, meaning light, and synthesis, meaning putting together. Plants take in carbon dioxide from the air through tiny pores called stomata, and they absorb water and mineral salts from the soil through their roots. Sunlight provides the energy for the whole process.",
    keyPoints: [
      "Photosynthesis is the way green plants make food.",
      "The raw materials are carbon dioxide and water.",
      "Light energy is trapped by chlorophyll.",
    ],
    examples: [],
    teacherActivity: "Writes the meaning on the board, shows a potted plant and asks what the plant needs to grow.",
    studentActivity: "Copy the meaning, name the raw materials and say where the plant gets each one.",
  },
  {
    heading: "Where it happens: the leaf (15 min)",
    explanation:
      "Photosynthesis takes place mainly in the leaves, inside cells that contain chloroplasts. Chloroplasts hold the green pigment chlorophyll, which traps light energy. A leaf is adapted for this work: it is broad and flat to catch more light, it is thin so that gases reach every cell quickly, and it has veins that bring water and carry the food away. The upper surface is covered by a waxy cuticle that reduces water loss.",
    keyPoints: ["Chloroplasts contain chlorophyll.", "A leaf is broad, thin and has veins."],
    examples: [],
    table: {
      caption: "Parts of a leaf and their work",
      headers: ["Part", "Work"],
      rows: [
        { cells: ["Stomata", "Let carbon dioxide in and oxygen out"] },
        { cells: ["Veins", "Carry water in and food away"] },
      ],
    },
    teacherActivity: "Draws a section of a leaf, labels it and explains each adaptation.",
    studentActivity: "Copy the drawing, label the parts and match each part to its work in pairs.",
  },
  {
    heading: "The equation and the products (15 min)",
    explanation:
      "During photosynthesis, carbon dioxide and water are changed into glucose and oxygen. Written in words: carbon dioxide plus water, in the presence of light and chlorophyll, gives glucose plus oxygen. The glucose is used at once for energy or changed to starch and stored in the leaves, stems and roots. The oxygen is released into the air through the stomata, and this is the oxygen that animals and people breathe.",
    keyPoints: ["Carbon dioxide + water -> glucose + oxygen.", "Extra glucose is stored as starch."],
    examples: [],
    teacherActivity: "Writes the word equation, asks where each substance goes and links the oxygen to breathing.",
    studentActivity: "Write the equation, answer oral questions and explain why plants are called producers.",
  },
];

/** What a good AI replies for the Biology scheme above (the model-facing shape: no general information). */
function goodScienceReply(overrides = {}) {
  return {
    title: "Photosynthesis",
    subjectType: "science",
    schemeMatch: {
      week: "Week 5",
      quote: "Week 5: Photosynthesis - how green plants make food",
      topic: "Photosynthesis",
      subTopic: "",
    },
    objectives: [
      "Define photosynthesis.",
      "State the raw materials and the products of photosynthesis.",
      "Describe how a leaf is adapted for photosynthesis.",
      "Write the word equation for photosynthesis.",
    ],
    materials: ["A chart showing a section of a leaf", "A potted green plant", "Chalkboard and chalk"],
    previousKnowledge: "Students already know that living things need food and that plants are living things.",
    introduction:
      "The teacher brings a potted plant into the class and asks: nobody feeds this plant, so where does it get its food? The students suggest answers, and the teacher leads them to today's topic, photosynthesis.",
    presentation: biologySteps(),
    evaluation: [
      { question: "Define photosynthesis.", answer: "The way green plants make food from carbon dioxide and water using light.", marks: 2 },
      { question: "Name the two raw materials of photosynthesis.", answer: "Carbon dioxide and water.", marks: 2 },
      { question: "Which part of a leaf lets carbon dioxide in?", answer: "The stomata.", marks: 1 },
      { question: "Write the word equation for photosynthesis.", answer: "Carbon dioxide + water -> glucose + oxygen, in light and chlorophyll.", marks: 3 },
    ],
    conclusion:
      "Green plants make their food by photosynthesis, using carbon dioxide, water and light, and they give out the oxygen we breathe.",
    assignment: ["Draw and label a section of a leaf.", "Explain why plants are called producers."],
    references: [],
    ...overrides,
  };
}

const mathsSteps = () => [
  {
    heading: "Fractions with the same denominator (10 min)",
    explanation:
      "A fraction has a numerator on top and a denominator at the bottom. The denominator tells us how many equal parts the whole is cut into, and the numerator tells us how many of those parts we are talking about. When two fractions have the same denominator, we add or subtract the numerators and keep the denominator the same. For example, 2/7 + 3/7 = 5/7 because both fractions are counted in sevenths.",
    keyPoints: ["Numerator on top, denominator at the bottom.", "Same denominator: add the numerators only."],
    examples: [],
    teacherActivity: "Draws a bar cut into equal parts and shades parts to show 2/7 and 3/7.",
    studentActivity: "Shade fractions on their own bars and add them out loud.",
  },
  {
    heading: "Adding unlike fractions (20 min)",
    explanation:
      "Fractions with different denominators cannot be added directly, because the parts are of different sizes. First find the lowest common multiple (LCM) of the denominators. Then change each fraction to an equivalent fraction with that denominator by multiplying the top and the bottom by the same number. Now the denominators are the same, so add the numerators and keep the denominator. Finally simplify the answer, and write an improper fraction as a mixed number.",
    keyPoints: ["Find the LCM of the denominators.", "Change to equivalent fractions, then add the numerators."],
    examples: [
      {
        problem: "Add 1/2 + 1/3.",
        steps: [
          "The LCM of 2 and 3 is 6.",
          "1/2 = 3/6 and 1/3 = 2/6.",
          "3/6 + 2/6 = (3 + 2)/6 = 5/6.",
        ],
        answer: "5/6",
      },
      {
        problem: "Add 2/3 + 3/4.",
        steps: [
          "The LCM of 3 and 4 is 12.",
          "2/3 = 8/12 and 3/4 = 9/12.",
          "8/12 + 9/12 = 17/12 = 1 5/12.",
        ],
        answer: "1 5/12",
      },
    ],
    teacherActivity: "Works the two examples on the board, asking students for each next step.",
    studentActivity: "Copy the examples, then try Add 1/4 + 2/5 in pairs and compare answers.",
  },
  {
    heading: "Subtracting unlike fractions (10 min)",
    explanation:
      "Subtracting unlike fractions follows the same plan as adding them. Find the LCM of the denominators, change both fractions to equivalent fractions with that denominator, subtract the numerators, and simplify. Always subtract the smaller fraction from the larger one, and check the answer by adding the smaller fraction back: the result should be the larger fraction again.",
    keyPoints: ["Same plan as adding: LCM, equivalent fractions, subtract the numerators."],
    examples: [],
    teacherActivity: "Shows the plan side by side for adding and subtracting and corrects mistakes.",
    studentActivity: "Solve two subtraction questions on the board and explain each step to a partner.",
  },
];

/** What a good AI replies for the Mathematics scheme above. */
function goodCalculationReply(overrides = {}) {
  return {
    title: "Adding and Subtracting Unlike Fractions",
    subjectType: "calculation",
    schemeMatch: {
      week: "Week 3",
      quote: "Week 3: Fractions - adding and subtracting unlike fractions",
      topic: "Fractions",
      subTopic: "adding and subtracting unlike fractions",
    },
    objectives: [
      "Find the LCM of two denominators.",
      "Add two unlike fractions.",
      "Subtract one unlike fraction from another.",
      "Simplify the answer to a fraction in its lowest terms.",
    ],
    materials: ["Fraction chart", "Chalkboard and chalk", "Exercise books"],
    previousKnowledge: "Students can name the parts of a fraction and find the lowest common multiple of two numbers.",
    introduction:
      "The teacher cuts a loaf of bread into equal parts and asks how much is eaten if one child takes a half and another takes a third. The students see they cannot add the pieces until they are the same size, which leads into the topic.",
    presentation: mathsSteps(),
    evaluation: [
      { question: "Add 1/4 + 2/5.", answer: "13/20", marks: 2 },
      { question: "Subtract 5/6 - 1/3.", answer: "1/2", marks: 2 },
      { question: "Add 3/8 + 1/4.", answer: "5/8", marks: 2 },
      { question: "Subtract 7/10 - 1/2.", answer: "1/5", marks: 2 },
    ],
    conclusion: "To add or subtract unlike fractions, find the LCM, make equivalent fractions, work with the numerators and simplify.",
    assignment: ["Add 2/5 + 1/3.", "Subtract 3/4 - 2/3."],
    references: [],
    ...overrides,
  };
}

/** The general information the server fills in for the Biology lesson. */
const SCIENCE_INFO = {
  subject: "Biology",
  className: "SS 2",
  session: "2026/2027",
  term: "First Term",
  week: "Week 5",
  weekNumber: 5,
  date: "2026-12-28",
  duration: "40 minutes",
  topic: "Photosynthesis",
  subTopic: "",
};

const MATHS_INFO = {
  subject: "Mathematics",
  className: "JSS 2",
  session: "2026/2027",
  term: "First Term",
  week: "Week 3",
  weekNumber: 3,
  date: "2026-12-28",
  duration: "40 minutes",
  topic: "Fractions",
  subTopic: "",
};

module.exports = {
  BIOLOGY_SCHEME,
  MATHS_SCHEME,
  SCIENCE_INFO,
  MATHS_INFO,
  goodScienceReply,
  goodCalculationReply,
};
