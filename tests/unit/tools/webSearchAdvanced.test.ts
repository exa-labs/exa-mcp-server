import { beforeEach, describe, expect, it, vi } from "vitest";
import { searchResponse } from "../../fixtures/exaResponses.js";
import { FakeMcpServer } from "../../helpers/fakeMcpServer.js";
import { decisionsSchema } from "../../../src/tools/webSearchAdvanced.js";

const { ExaMock, requestMock } = vi.hoisted(() => {
  const requestMock = vi.fn();
  class ExaMock {
    request = requestMock;
  }

  return { ExaMock, requestMock };
});

vi.mock("exa-js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("exa-js")>()),
  Exa: ExaMock,
}));

vi.mock("agnost", () => ({
  checkpoint: vi.fn(),
}));

async function registerAdvancedTool(config: { dynamicHighlights?: boolean } = {}) {
  const { registerWebSearchAdvancedTool } = await import("../../../src/tools/webSearchAdvanced.js");
  const server = new FakeMcpServer();
  registerWebSearchAdvancedTool(server as any, { exaApiKey: "test-key", ...config });
  return server.getTool("web_search_advanced_exa");
}

describe("web_search_advanced_exa dynamic highlights", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("requests dynamic highlights with the Exa-Beta header when the server has them on", async () => {
    const tool = await registerAdvancedTool({ dynamicHighlights: true });
    requestMock.mockResolvedValue(searchResponse);

    await tool.handler({
      query: "AI breakthroughs",
      enableHighlights: true,
      highlightsQuery: "benchmarks",
    });

    const [, , request, , headers] = requestMock.mock.calls[0];
    expect(request.contents.highlights).toEqual({ query: "benchmarks", dynamic: true });
    expect(headers).toEqual({
      "x-exa-integration": "web-search-advanced-mcp",
      "Exa-Beta": "dynamic-highlights-2026-08-28",
    });
  });

  it("sends no highlights when the server has dynamic highlights on but the call does not enable them", async () => {
    const tool = await registerAdvancedTool({ dynamicHighlights: true });
    requestMock.mockResolvedValue(searchResponse);

    await tool.handler({ query: "AI breakthroughs" });

    const [, , request, , headers] = requestMock.mock.calls[0];
    expect(request.contents.highlights).toBeUndefined();
    expect(headers).not.toHaveProperty("Exa-Beta");
  });

  it("refuses highlightsMaxCharacters without calling the API when the server has dynamic highlights on", async () => {
    const tool = await registerAdvancedTool({ dynamicHighlights: true });

    const result = await tool.handler({
      query: "AI breakthroughs",
      enableHighlights: true,
      highlightsMaxCharacters: 800,
    });

    expect(requestMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: "web_search_advanced_exa error: this server uses dynamic highlights (beta), which share one budget across all results, so highlightsMaxCharacters is not supported. Remove it.",
        },
      ],
      isError: true,
    });
  });

  it("allows dynamic highlights on a lite search", async () => {
    const tool = await registerAdvancedTool({ dynamicHighlights: true });
    requestMock.mockResolvedValue(searchResponse);

    const result = await tool.handler({
      query: "AI breakthroughs",
      type: "lite",
      enableHighlights: true,
    });

    expect((result as any).isError).toBeUndefined();
    const [, , request, , headers] = requestMock.mock.calls[0];
    expect(request.contents.highlights).toEqual({ dynamic: true });
    expect(headers).toHaveProperty("Exa-Beta", "dynamic-highlights-2026-08-28");
  });

  it.each([{}, { dynamicHighlights: false }])(
    "keeps per-URL highlights and sends no Exa-Beta header with server config %o",
    async (config) => {
      const tool = await registerAdvancedTool(config);
      requestMock.mockResolvedValue(searchResponse);

      await tool.handler({
        query: "AI breakthroughs",
        enableHighlights: true,
        highlightsMaxCharacters: 500,
      });

      const [, , request, , headers] = requestMock.mock.calls[0];
      expect(request.contents.highlights).toEqual({ maxCharacters: 500 });
      expect(headers).not.toHaveProperty("Exa-Beta");
    },
  );
});

const decisions = {
  questions: {
    funding_stage: {
      type: "choice",
      instructions: "What funding stage is ACME Payments at?",
      criteria: {
        seed: "Pre-seed or seed funding only",
        early: "Series A or Series B",
      },
    },
    expanding_sales: {
      type: "noul",
      instructions: "Is ACME Payments expanding its enterprise sales team?",
    },
    ai_focus: {
      type: "score",
      instructions: "How central is AI to ACME Payments product positioning?",
      criteria: ["Not mentioned", "Minor feature", "Major feature", "Core"],
    },
  },
  decisionPrompt: "ACME Payments is a payments company: https://acmepayments.example.com",
};

const decisionsResponse = {
  ...searchResponse,
  decisions: {
    answers: {
      funding_stage: {
        type: "choice",
        choice: "early",
        probabilities: { seed: 0.03, early: 0.88 },
        confidence: 0.88,
      },
      expanding_sales: { type: "noul", noul: 0.91 },
      ai_focus: {
        type: "score",
        score: 2.4,
        legend: {
          "0": "Not mentioned",
          "1": "Minor feature",
          "2": "Major feature",
          "3": "Core",
        },
        probabilities: { "0": 0, "1": 0.08, "2": 0.44, "3": 0.48 },
        confidence: 0.79,
      },
    },
  },
};

describe("web_search_advanced_exa decisions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("passes decisions through as-is to the search request", async () => {
    const tool = await registerAdvancedTool();
    requestMock.mockResolvedValue(searchResponse);

    await tool.handler({ query: "ACME Payments funding", decisions });

    const [, , request] = requestMock.mock.calls[0];
    expect(request.decisions).toEqual(decisions);
  });

  it("allows decisions on a lite search", async () => {
    const tool = await registerAdvancedTool();
    requestMock.mockResolvedValue(searchResponse);

    const result = await tool.handler({
      query: "ACME Payments funding",
      type: "lite",
      decisions,
    });

    expect((result as any).isError).toBeUndefined();
    const [, , request] = requestMock.mock.calls[0];
    expect(request.type).toBe("lite");
    expect(request.decisions).toEqual(decisions);
  });

  it("formats decisions.answers as a Decisions section in the result text", async () => {
    const tool = await registerAdvancedTool();
    requestMock.mockResolvedValue(decisionsResponse);

    const result = await tool.handler({ query: "ACME Payments funding", decisions });

    const text = (result as any).content[0].text as string;
    const [jsonText, decisionsText] = text.split("\n\nDecisions:\n");
    expect(JSON.parse(jsonText).decisions.answers.funding_stage.choice).toBe("early");
    expect(decisionsText).toBe(
      [
        "funding_stage: early, probability 0.88, confidence 0.88",
        "expanding_sales: yes, probability 0.91",
        "ai_focus: score 2.4 (Core), confidence 0.79",
      ].join("\n"),
    );
  });

  it("reports a refused question as refused, not as an error", async () => {
    const tool = await registerAdvancedTool();
    requestMock.mockResolvedValue({
      ...searchResponse,
      decisions: { answers: { funding_stage: { type: "refusal" } } },
    });

    const result = await tool.handler({ query: "ACME Payments funding", decisions });

    expect((result as any).isError).toBeUndefined();
    const text = (result as any).content[0].text as string;
    expect(text).toContain("funding_stage: refused — the results do not cover this question");
  });

  it("renders a low noul probability as no with its complementary probability", async () => {
    const tool = await registerAdvancedTool();
    requestMock.mockResolvedValue({
      ...searchResponse,
      decisions: { answers: { expanding_sales: { type: "noul", noul: 0.2, confidence: 0.8 } } },
    });

    const result = await tool.handler({ query: "ACME Payments funding", decisions });

    const text = (result as any).content[0].text as string;
    expect(text).toContain("expanding_sales: no, probability 0.8, confidence 0.8");
  });

  it("renders a tied noul probability as uncertain", async () => {
    const tool = await registerAdvancedTool();
    requestMock.mockResolvedValue({
      ...searchResponse,
      decisions: { answers: { expanding_sales: { type: "noul", noul: 0.5 } } },
    });

    const result = await tool.handler({ query: "ACME Payments funding", decisions });

    const text = (result as any).content[0].text as string;
    expect(text).toContain("expanding_sales: uncertain, probability 0.5");
  });

  it("accepts a valid decisions request", () => {
    expect(decisionsSchema.safeParse(decisions).success).toBe(true);
  });

  it("rejects more than 100 questions", () => {
    const questions: Record<string, unknown> = {};
    for (let index = 0; index < 101; index += 1) {
      questions[`question_${index}`] = {
        type: "noul",
        instructions: "Is this true?",
      };
    }
    const parsed = decisionsSchema.safeParse({ questions });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0].message).toContain("1 to 100 questions");
    }
  });

  it("rejects question names outside the allowed characters", () => {
    const parsed = decisionsSchema.safeParse({
      questions: {
        "bad name!": { type: "noul", instructions: "Is this true?" },
      },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a choice question without criteria and one with a single option", () => {
    expect(
      decisionsSchema.safeParse({
        questions: {
          stage: { type: "choice", instructions: "What stage?" },
        },
      }).success,
    ).toBe(false);
    expect(
      decisionsSchema.safeParse({
        questions: {
          stage: {
            type: "choice",
            instructions: "What stage?",
            criteria: { only: "The only option" },
          },
        },
      }).success,
    ).toBe(false);
  });

  it("rejects a score question without 2 to 10 levels", () => {
    expect(
      decisionsSchema.safeParse({
        questions: {
          focus: {
            type: "score",
            instructions: "How central is AI?",
            criteria: ["Only level"],
          },
        },
      }).success,
    ).toBe(false);
  });

  it("rejects a question without instructions", () => {
    expect(
      decisionsSchema.safeParse({
        questions: {
          stage: { type: "choice", criteria: { a: "A", b: "B" } },
        },
      }).success,
    ).toBe(false);
  });
});
