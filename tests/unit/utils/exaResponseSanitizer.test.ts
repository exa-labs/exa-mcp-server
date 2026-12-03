import { describe, expect, it } from "vitest";
import {
  sanitizeContentsResponse,
  sanitizeDeepSearchStructuredResponse,
  sanitizeSearchNotices,
  sanitizeSearchResponse,
  sanitizeSearchWarnings,
  stripSensitiveKeys,
} from "../../../src/utils/exaResponseSanitizer.js";

describe("exaResponseSanitizer", () => {
  it("removes sensitive keys recursively", () => {
    expect(
      stripSensitiveKeys({
        title: "Visible",
        requestTags: ["internal"],
        nested: {
          requestTags: { trace: "hidden" },
          keep: "value",
        },
      }),
    ).toEqual({
      title: "Visible",
      nested: {
        keep: "value",
      },
    });
  });

  it("keeps safe search fields and drops invalid or sensitive response data", () => {
    const sanitized = sanitizeSearchResponse({
      requestId: "request-1",
      resolvedSearchType: "auto",
      requestTags: { trace: "hidden" },
      results: [
        {
          id: "result-1",
          title: "Example",
          url: "https://example.com",
          highlights: ["useful highlight", 123],
          entities: [{ name: "Entity", requestTags: ["hidden"] }, "bad entity"],
          requestTags: ["hidden"],
        },
        "bad result",
      ],
      statuses: [
        { id: "https://example.com", status: "success", source: "search" },
        { id: "missing-source", status: "success" },
      ],
      costDollars: {
        total: 0.01,
        requestTags: ["hidden"],
      },
      searchTime: 0.12,
    });

    expect(sanitized).toEqual({
      requestId: "request-1",
      resolvedSearchType: "auto",
      statuses: [{ id: "https://example.com", status: "success", source: "search" }],
      results: [
        {
          id: "result-1",
          title: "Example",
          url: "https://example.com",
          highlights: ["useful highlight"],
          entities: [{ name: "Entity" }],
        },
      ],
      searchTime: 0.12,
      costDollars: {
        total: 0.01,
      },
    });
  });

  it("sanitizes contents responses through the same top-level response rules", () => {
    const sanitized = sanitizeContentsResponse({
      results: [
        {
          title: "Fetched",
          url: "https://example.com/fetched",
          text: "Body text",
          requestTags: ["hidden"],
        },
      ],
    });

    expect(sanitized).toEqual({
      results: [
        {
          title: "Fetched",
          url: "https://example.com/fetched",
          text: "Body text",
        },
      ],
    });
  });

  it("preserves structured deep search output content while sanitizing grounding", () => {
    const sanitized = sanitizeDeepSearchStructuredResponse({
      output: {
        content: { answer: "Structured answer", requestTags: ["preserved in content"] },
        grounding: [
          {
            field: "answer",
            confidence: "high",
            citations: [
              { url: "https://example.com", title: "Citation" },
              { url: "missing-title" },
            ],
          },
        ],
      },
      results: [{ title: "Result", url: "https://example.com" }],
    });

    expect(sanitized).toEqual({
      output: {
        content: { answer: "Structured answer", requestTags: ["preserved in content"] },
        grounding: [
          {
            field: "answer",
            confidence: "high",
            citations: [{ url: "https://example.com", title: "Citation" }],
          },
        ],
      },
      results: [{ title: "Result", url: "https://example.com" }],
    });
  });

  it("keeps well-formed notices with their details and drops malformed ones", () => {
    expect(
      sanitizeSearchNotices([
        {
          code: "RESTRICTIONS_RELAXED",
          path: "/query",
          message: "Relaxed.",
          details: { relaxed: [{ kind: "site" }], requestTags: ["hidden"] },
        },
        { code: "FUTURE_CODE", path: "/query", message: "Unknown codes pass.", details: "text" },
        { code: "NO_MESSAGE", path: "/query" },
        "bad notice",
      ]),
    ).toEqual([
      {
        code: "RESTRICTIONS_RELAXED",
        path: "/query",
        message: "Relaxed.",
        details: { relaxed: [{ kind: "site" }] },
      },
      { code: "FUTURE_CODE", path: "/query", message: "Unknown codes pass." },
    ]);
    expect(sanitizeSearchNotices([{ code: "X" }])).toBeUndefined();
    expect(sanitizeSearchNotices(undefined)).toBeUndefined();
  });

  it("keeps well-formed warnings without any extra fields", () => {
    expect(
      sanitizeSearchWarnings([
        { code: "IGNORED_FIELD", path: "/startCrawlDate", message: "Ignored.", extra: 1 },
        { code: "IGNORED_FIELD", path: 3, message: "Bad path." },
      ]),
    ).toEqual([{ code: "IGNORED_FIELD", path: "/startCrawlDate", message: "Ignored." }]);
    expect(sanitizeSearchWarnings([])).toBeUndefined();
  });

  it("keeps well-formed decisions answers and drops malformed ones", () => {
    const sanitized = sanitizeSearchResponse({
      results: [{ url: "https://example.com" }],
      decisions: {
        answers: {
          funding_stage: {
            type: "choice",
            choice: "early",
            probabilities: { seed: 0.03, early: 0.88, bogus: "high" },
            confidence: 0.88,
            requestTags: ["hidden"],
          },
          expanding_sales: { type: "noul", noul: 0.91 },
          ai_focus: {
            type: "score",
            score: 2.4,
            legend: { "0": "Not mentioned", "3": "Core", bad: 4 },
            probabilities: { "2": 0.44, "3": 0.48 },
            confidence: 0.79,
          },
          unanswered: { type: "refusal" },
          future_shape: { type: "verdict", verdict: "yes", requestTags: ["hidden"] },
          typeless: { choice: "early" },
          not_an_answer: "early",
        },
      },
    });

    expect(sanitized.decisions).toEqual({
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
          legend: { "0": "Not mentioned", "3": "Core" },
          probabilities: { "2": 0.44, "3": 0.48 },
          confidence: 0.79,
        },
        unanswered: { type: "refusal" },
        future_shape: { type: "verdict", verdict: "yes" },
      },
    });
  });

  it("leaves decisions out when the response carries no answers", () => {
    expect(sanitizeSearchResponse({ results: [], decisions: {} }).decisions).toBeUndefined();
    expect(
      sanitizeSearchResponse({ results: [], decisions: { answers: {} } }).decisions,
    ).toBeUndefined();
    expect(sanitizeSearchResponse({ results: [] }).decisions).toBeUndefined();
  });

  it("leaves notices and warnings out of sanitized search responses", () => {
    const notes = {
      warnings: [{ code: "IGNORED_FIELD", path: "/startCrawlDate", message: "Ignored." }],
      notices: [{ code: "RESTRICTIONS_RELAXED", path: "/query", message: "Relaxed." }],
    };

    const search = sanitizeSearchResponse({ results: [{ url: "https://example.com" }], ...notes });
    expect(search).toEqual({ results: [{ url: "https://example.com" }] });

    const deep = sanitizeDeepSearchStructuredResponse({ results: [], ...notes });
    expect(deep).toEqual({});
  });
});
