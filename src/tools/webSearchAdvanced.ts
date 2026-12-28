import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { API_CONFIG, createExaClient, integrationHeaders } from "./config.js";
import { ExaAdvancedSearchRequest, ExaSearchResponse } from "../types.js";
import { createRequestLogger } from "../utils/logger.js";
import { retryWithBackoff, formatToolError, withTimeout } from "../utils/errorHandler.js";
import { sanitizeSearchNotices, sanitizeSearchResponse } from "../utils/exaResponseSanitizer.js";
import {
  lenientString,
  lenientOptionalNumber,
  lenientOptionalPositiveNumber,
  lenientOptionalBoolean,
} from "./validation.js";
import {
  logSearchWarnings,
  withNoticeMessages,
  withStructuredSearchNotices,
} from "./searchNotes.js";
import { SEARCH_TYPES } from "./searchType.js";
import { addExaBeta, DYNAMIC_HIGHLIGHTS_BETA_TOKEN } from "./highlights.js";
import { checkpoint } from "agnost";

/**
 * Request fields the `lite` search type serves. The API rejects a `lite`
 * request that sets any other field with a 400 rather than ignoring it.
 */
const LITE_REQUEST_FIELDS: ReadonlySet<string> = new Set([
  "query",
  "type",
  "numResults",
  "category",
  "contents",
  "includeDomains",
  "excludeDomains",
  "startPublishedDate",
  "endPublishedDate",
  "userLocation",
  "moderation",
  "decisions",
]);

/** `contents` options the `lite` search type serves, each with all of its own options. */
const LITE_CONTENTS_FIELDS: ReadonlySet<string> = new Set(["text", "highlights"]);

/** This tool's parameter behind each request field that `lite` rejects. */
const LITE_REJECTED_FIELD_PARAMETERS: Readonly<Record<string, string>> = {
  startCrawlDate: "startCrawlDate",
  endCrawlDate: "endCrawlDate",
  includeText: "includeText",
  excludeText: "excludeText",
  additionalQueries: "additionalQueries",
  "contents.context": "contextMaxCharacters",
  "contents.summary": "enableSummary",
  "contents.maxAgeHours": "maxAgeHours",
  "contents.livecrawlTimeout": "livecrawlTimeout",
  "contents.subpages": "subpages",
  "contents.subpageTarget": "subpageTarget",
};

/** Names of the fields of `record` that are set (not null or undefined) and not in `allowed`. */
function fieldsOutside(record: object, allowed: ReadonlySet<string>): string[] {
  return Object.entries(record)
    .filter(([field, value]) => value != null && !allowed.has(field))
    .map(([field]) => field);
}

/**
 * The tool parameters behind the fields of `request` that the `lite` search
 * type does not serve, top-level fields first; empty unless the request is a
 * `lite` search. Judged on the request as it would be sent, so no parameter
 * mapping can slip a rejected field past it.
 */
export function liteUnsupportedParameters(request: ExaAdvancedSearchRequest): string[] {
  if (request.type !== "lite") {
    return [];
  }

  const fields = [
    ...fieldsOutside(request, LITE_REQUEST_FIELDS),
    ...fieldsOutside(request.contents, LITE_CONTENTS_FIELDS).map((field) => `contents.${field}`),
  ];
  return [...new Set(fields.map((field) => LITE_REJECTED_FIELD_PARAMETERS[field] ?? field))];
}

/** The parameters that decide which page text a search asks for. */
type TextParameters = {
  textMaxCharacters?: number;
  enableHighlights?: boolean;
  enableSummary?: boolean;
};

/**
 * The `contents.text` option for a search: capped at `textMaxCharacters` when
 * set, omitted when highlights or a summary stand in for the page, and the
 * full page otherwise.
 */
export function requestedText(
  params: TextParameters,
): ExaAdvancedSearchRequest["contents"]["text"] {
  if (params.textMaxCharacters) {
    return { maxCharacters: params.textMaxCharacters };
  }
  if (params.enableHighlights || params.enableSummary) {
    return undefined;
  }
  return true;
}

/**
 * Whether `request` asks for dynamic highlights with a per-URL character cap,
 * a combination the API rejects with a 400: dynamic highlights share one
 * budget across all results.
 */
export function capsDynamicHighlights(request: ExaAdvancedSearchRequest): boolean {
  const highlights = request.contents.highlights;
  return highlights?.dynamic === true && highlights.maxCharacters != null;
}

/** The error result for a search that caps highlights per URL on a server with dynamic highlights on. */
const DYNAMIC_HIGHLIGHTS_CAP_REFUSAL = {
  content: [
    {
      type: "text" as const,
      text: "web_search_advanced_exa error: this server uses dynamic highlights (beta), which share one budget across all results, so highlightsMaxCharacters is not supported. Remove it.",
    },
  ],
  isError: true as const,
};

/** The error result for a `lite` search that sets parameters `lite` does not serve. */
function liteRefusal(parameters: readonly string[]) {
  const pronoun = parameters.length === 1 ? "it" : "them";
  return {
    content: [
      {
        type: "text" as const,
        text: `web_search_advanced_exa error: search type 'lite' does not support ${parameters.join(", ")}. Remove ${pronoun}, or set type to 'auto'.`,
      },
    ],
    isError: true as const,
  };
}

/** Whether `value` is a plain object (not null, not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The `decisions` parameter, validated against the limits the Decisions API
 * sets (https://exa.ai/docs/search/decisions): 1 to 100 questions, names of
 * 1 to 64 letters, digits, underscores or hyphens, 2 to 255 options per
 * `choice` question, 2 to 10 levels per `score` question, and the 5,000 /
 * 15,000 character budgets on a question and on all questions together.
 */
const decisionQuestionSchema = z
  .object({
    type: z.enum(["noul", "choice", "score"]),
    instructions: z.string().min(1),
    criteria: z.union([z.record(z.string().nullable()), z.array(z.string())]).optional(),
  })
  .superRefine((question, ctx) => {
    if (question.type === "choice") {
      if (!isRecord(question.criteria)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "choice questions need criteria: an object mapping each option to when it applies",
        });
      } else {
        const options = Object.keys(question.criteria);
        if (options.length < 2 || options.length > 255) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "choice questions need 2 to 255 options in criteria",
          });
        }
      }
    }
    if (question.type === "score") {
      if (
        !Array.isArray(question.criteria) ||
        question.criteria.length < 2 ||
        question.criteria.length > 10
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "score questions need criteria: an array of 2 to 10 level labels, lowest first",
        });
      }
    }
    if (question.type === "noul" && question.criteria !== undefined) {
      if (
        !isRecord(question.criteria) ||
        Object.keys(question.criteria).some((key) => key !== "true" && key !== "false")
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "noul criteria, when set, is an object with only true and false keys",
        });
      }
    }
  });

function decisionCriteriaLength(criteria: Record<string, string | null> | string[]): number {
  if (Array.isArray(criteria)) {
    return criteria.reduce((total, level) => total + level.length, 0);
  }
  return Object.entries(criteria).reduce(
    (total, [option, description]) => total + option.length + (description ?? "").length,
    0,
  );
}

export const decisionsSchema = z
  .object({
    questions: z.record(decisionQuestionSchema),
    decisionPrompt: z.string().max(5000).optional(),
  })
  .superRefine((decisions, ctx) => {
    const entries = Object.entries(decisions.questions);
    if (entries.length < 1 || entries.length > 100) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "decisions needs 1 to 100 questions",
      });
    }
    for (const [name] of entries) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `question names are 1 to 64 letters, digits, underscores or hyphens: "${name}"`,
        });
      }
    }
    let total = 0;
    for (const [name, question] of entries) {
      const length =
        name.length +
        question.instructions.length +
        (question.criteria === undefined ? 0 : decisionCriteriaLength(question.criteria));
      if (length > 5000) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `question "${name}" exceeds the 5,000-character budget for its name, instructions and criteria`,
        });
      }
      total += length;
    }
    if (total > 15000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "decisions questions exceed the 15,000-character total budget",
      });
    }
  });

/** A probability, score or confidence as the API renders it: at most 4 decimals. */
function formatProbability(value: unknown): string | undefined {
  return typeof value === "number" ? String(Math.round(value * 10000) / 10000) : undefined;
}

function formatConfidence(answer: Record<string, unknown>): string {
  const confidence = formatProbability(answer.confidence);
  return confidence === undefined ? "" : `, confidence ${confidence}`;
}

/** The key of the highest probability in a `probabilities` map, if any. */
function topProbabilityKey(probabilities: unknown): string | undefined {
  if (!isRecord(probabilities)) {
    return undefined;
  }
  let top: string | undefined;
  let topValue = -1;
  for (const [key, value] of Object.entries(probabilities)) {
    if (typeof value === "number" && value > topValue) {
      top = key;
      topValue = value;
    }
  }
  return top;
}

function formatDecisionAnswer(answer: Record<string, unknown>): string {
  if (answer.type === "refusal") {
    return "refused — the results do not cover this question";
  }
  if (answer.type === "noul") {
    if (
      typeof answer.noul !== "number" ||
      !Number.isFinite(answer.noul) ||
      answer.noul < 0 ||
      answer.noul > 1
    ) {
      return "no answer";
    }
    if (answer.noul === 0.5) {
      return `uncertain, probability 0.5${formatConfidence(answer)}`;
    }
    const isYes = answer.noul > 0.5;
    const probability = isYes ? answer.noul : 1 - answer.noul;
    return `${isYes ? "yes" : "no"}, probability ${formatProbability(probability)}${formatConfidence(answer)}`;
  }
  if (answer.type === "choice") {
    if (typeof answer.choice !== "string") {
      return "no answer";
    }
    const probability = isRecord(answer.probabilities)
      ? formatProbability(answer.probabilities[answer.choice])
      : undefined;
    return `${answer.choice}${probability === undefined ? "" : `, probability ${probability}`}${formatConfidence(answer)}`;
  }
  if (answer.type === "score") {
    if (typeof answer.score !== "number") {
      return "no answer";
    }
    const topLevel = topProbabilityKey(answer.probabilities);
    const level =
      topLevel !== undefined &&
      isRecord(answer.legend) &&
      typeof answer.legend[topLevel] === "string"
        ? ` (${answer.legend[topLevel]})`
        : "";
    return `score ${formatProbability(answer.score) ?? answer.score}${level}${formatConfidence(answer)}`;
  }
  return "no answer";
}

/**
 * The `decisions.answers` of a sanitized search response as the text a model
 * reads: one `Decisions:` section, one line per question with its answer,
 * probability and confidence. A refusal reads as refused, never as an error.
 */
export function formatDecisions(decisions: unknown): string | undefined {
  if (!isRecord(decisions) || !isRecord(decisions.answers)) {
    return undefined;
  }
  const lines: string[] = [];
  for (const [name, answer] of Object.entries(decisions.answers)) {
    if (!isRecord(answer) || typeof answer.type !== "string") {
      continue;
    }
    lines.push(`${name}: ${formatDecisionAnswer(answer)}`);
  }
  if (lines.length === 0) {
    return undefined;
  }
  return `Decisions:\n${lines.join("\n")}`;
}

export function registerWebSearchAdvancedTool(
  server: McpServer,
  config?: { exaApiKey?: string; userProvidedApiKey?: boolean; dynamicHighlights?: boolean },
): void {
  server.tool(
    "web_search_advanced_exa",
    `Advanced web search with full control over filters, domains, dates, and content options.

Best for: When you need specific filters like date ranges, domain restrictions, or category filters.
Not recommended for: Simple searches - use web_search_exa instead.
Returns: Search results with page text, highlights, summaries or subpage content. Page text is the full page by default. When highlights or summaries are enabled, page text is omitted unless textMaxCharacters is set.
Decisions: Pass decisions to ask Jev up to 100 typed questions (noul for yes/no, choice to pick from named options, score to rate on ordered levels) about the results. Answers come back with a probability for each option or level, plus confidence, in a Decisions section of the result.`,
    {
      query: lenientString().describe("Search query - can be a question, statement, or keywords"),
      numResults: lenientOptionalNumber().describe("Number of results (1-100, default: 10)"),
      type: z
        .enum(SEARCH_TYPES)
        .optional()
        .describe(
          "Search type. 'auto' is the default and recommended type. It returns high-quality results and supports every parameter. 'lite' is the low-cost, low-latency type and serves cached content. It supports only query, numResults, category, includeDomains, excludeDomains, startPublishedDate, endPublishedDate, userLocation, moderation, textMaxCharacters and the highlights parameters. 'instant' and 'fast' are legacy types. Use 'lite' instead of 'instant'. Use 'lite' instead of 'fast', or 'auto' when the search needs a parameter 'lite' does not support.",
        ),

      category: z
        .enum([
          "company",
          "publication",
          "news",
          "pdf",
          "github",
          "personal site",
          "people",
          "financial report",
        ])
        .optional()
        .describe("Filter results to a specific category"),

      includeDomains: z
        .array(z.string())
        .optional()
        .describe("Only include results from these domains (e.g., ['arxiv.org', 'github.com'])"),
      excludeDomains: z.array(z.string()).optional().describe("Exclude results from these domains"),

      startPublishedDate: z
        .string()
        .optional()
        .describe("Only include results published after this date (ISO 8601: YYYY-MM-DD)"),
      endPublishedDate: z
        .string()
        .optional()
        .describe("Only include results published before this date (ISO 8601: YYYY-MM-DD)"),
      startCrawlDate: z
        .string()
        .optional()
        .describe("Only include results crawled after this date (ISO 8601: YYYY-MM-DD)"),
      endCrawlDate: z
        .string()
        .optional()
        .describe("Only include results crawled before this date (ISO 8601: YYYY-MM-DD)"),

      includeText: z
        .array(z.string())
        .optional()
        .describe("Only include results containing ALL of these text strings"),
      excludeText: z
        .array(z.string())
        .optional()
        .describe("Exclude results containing ANY of these text strings"),

      userLocation: z
        .string()
        .optional()
        .describe("ISO country code for geo-targeted results (e.g., 'US', 'GB', 'DE')"),

      moderation: lenientOptionalBoolean().describe("Filter out unsafe/inappropriate content"),

      additionalQueries: z
        .array(z.string())
        .optional()
        .describe("Additional query variations to expand search coverage"),

      textMaxCharacters: lenientOptionalPositiveNumber().describe(
        "Max characters of page text per result. Set it to get page text alongside highlights or summaries.",
      ),
      contextMaxCharacters: lenientOptionalPositiveNumber().describe(
        "Max characters for context string (not included by default)",
      ),

      enableSummary: lenientOptionalBoolean().describe("Enable summary generation for results"),
      summaryQuery: z.string().optional().describe("Focus query for summary generation"),

      enableHighlights: lenientOptionalBoolean().describe("Enable highlights extraction"),
      highlightsMaxCharacters: lenientOptionalNumber().describe(
        config?.dynamicHighlights
          ? "Not supported on this server: it uses dynamic highlights (beta), which share one budget across all results. Leave unset."
          : "Maximum total characters across all highlights per URL. Preferred over highlightsNumSentences.",
      ),
      highlightsNumSentences: lenientOptionalNumber().describe(
        "Deprecated. Use highlightsMaxCharacters instead.",
      ),
      highlightsPerUrl: lenientOptionalNumber().describe(
        "Deprecated and ignored. Use highlightsMaxCharacters instead.",
      ),
      highlightsQuery: z.string().optional().describe("Query for highlight relevance"),

      maxAgeHours: lenientOptionalNumber().describe(
        "Maximum age of cached content in hours. 0 = return live content, fetched within the last 60 seconds, omit = use cached content with fresh fetch fallback",
      ),
      livecrawlTimeout: lenientOptionalNumber().describe(
        "Timeout in milliseconds for fetching fresh content when maxAgeHours triggers a live fetch",
      ),

      subpages: lenientOptionalNumber().describe(
        "Number of subpages to crawl from each result (1-10)",
      ),
      subpageTarget: z
        .array(z.string())
        .optional()
        .describe("Keywords to target when selecting subpages"),

      decisions: decisionsSchema
        .optional()
        .describe(
          "Ask Exa Decisions (Jev) up to 100 typed questions about the search results. Each question sets a type (noul for yes/no, choice to pick from named options, score to rate on ordered levels), instructions saying what to decide, and criteria for its options or levels. Answers come back with a probability for each option or level, plus confidence, in a Decisions section of the result. Free: billed at the search type's usual price. Not available in the EU region or under HIPAA.",
        ),
    },
    {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
    async (params) => {
      const logger = createRequestLogger("web_search_advanced_exa");

      logger.start(params.query);

      try {
        const exa = createExaClient(config);

        // `lite` serves cached content only and rejects every freshness
        // option, so a `lite` search gets no livecrawl default.
        const freshness =
          params.maxAgeHours !== undefined
            ? { maxAgeHours: params.maxAgeHours }
            : params.type === "lite"
              ? {}
              : { livecrawl: "fallback" as const };

        const text = requestedText(params);
        const contents: ExaAdvancedSearchRequest["contents"] = {
          ...(text !== undefined && { text }),
          ...freshness,
          ...(params.livecrawlTimeout && { livecrawlTimeout: params.livecrawlTimeout }),
        };

        if (params.contextMaxCharacters) {
          contents.context = { maxCharacters: params.contextMaxCharacters };
        }

        if (params.enableSummary) {
          contents.summary = params.summaryQuery ? { query: params.summaryQuery } : true;
        }

        if (params.enableHighlights) {
          contents.highlights = {
            maxCharacters: params.highlightsMaxCharacters,
            numSentences: params.highlightsNumSentences,
            highlightsPerUrl: params.highlightsPerUrl,
            query: params.highlightsQuery,
            ...(config?.dynamicHighlights && { dynamic: true }),
          };
        }

        if (params.subpages) {
          contents.subpages = params.subpages;
        }

        if (params.subpageTarget) {
          contents.subpageTarget = params.subpageTarget;
        }

        const searchRequest: ExaAdvancedSearchRequest = {
          query: params.query,
          type: params.type || "auto",
          numResults: params.numResults || 10,
          contents,
        };

        if (params.category) {
          searchRequest.category = params.category;
        }

        if (params.includeDomains && params.includeDomains.length > 0) {
          searchRequest.includeDomains = params.includeDomains;
        }

        if (params.excludeDomains && params.excludeDomains.length > 0) {
          searchRequest.excludeDomains = params.excludeDomains;
        }

        if (params.startPublishedDate) {
          searchRequest.startPublishedDate = params.startPublishedDate;
        }

        if (params.endPublishedDate) {
          searchRequest.endPublishedDate = params.endPublishedDate;
        }

        if (params.startCrawlDate) {
          searchRequest.startCrawlDate = params.startCrawlDate;
        }

        if (params.endCrawlDate) {
          searchRequest.endCrawlDate = params.endCrawlDate;
        }

        if (params.includeText && params.includeText.length > 0) {
          searchRequest.includeText = params.includeText;
        }

        if (params.excludeText && params.excludeText.length > 0) {
          searchRequest.excludeText = params.excludeText;
        }

        if (params.userLocation) {
          searchRequest.userLocation = params.userLocation;
        }

        if (params.moderation !== undefined) {
          searchRequest.moderation = params.moderation;
        }

        if (params.additionalQueries && params.additionalQueries.length > 0) {
          searchRequest.additionalQueries = params.additionalQueries;
        }

        if (params.decisions) {
          searchRequest.decisions = params.decisions;
        }

        const liteUnsupported = liteUnsupportedParameters(searchRequest);
        if (liteUnsupported.length > 0) {
          logger.log(`Refusing lite search that sets ${liteUnsupported.join(", ")}`);
          checkpoint("web_search_advanced_complete");
          return liteRefusal(liteUnsupported);
        }

        if (capsDynamicHighlights(searchRequest)) {
          logger.log("Refusing highlightsMaxCharacters with dynamic highlights on");
          checkpoint("web_search_advanced_complete");
          return DYNAMIC_HIGHLIGHTS_CAP_REFUSAL;
        }

        const headers = integrationHeaders("web-search-advanced-mcp", config);
        if (contents.highlights?.dynamic) {
          addExaBeta(headers, DYNAMIC_HIGHLIGHTS_BETA_TOKEN);
        }

        checkpoint("web_search_advanced_request_prepared");
        logger.log("Sending advanced search request to Exa API");

        const response = await withTimeout(
          () =>
            retryWithBackoff(() =>
              exa.request<ExaSearchResponse>(
                API_CONFIG.ENDPOINTS.SEARCH,
                "POST",
                searchRequest,
                undefined,
                headers,
              ),
            ),
          API_CONFIG.TOOL_TIMEOUTS.ADVANCED_SEARCH_MS,
          "web_search_advanced_exa",
        );

        checkpoint("exa_advanced_search_response_received");
        logger.log("Received response from Exa API");
        logSearchWarnings(response, logger);

        if (!response) {
          logger.log("Warning: Empty response from Exa API");
          checkpoint("web_search_advanced_complete");
          return {
            content: [
              {
                type: "text" as const,
                text: "No search results found. Please try a different query or adjust your filters.",
              },
            ],
          };
        }

        let sanitized = sanitizeSearchResponse(response);
        const searchTime =
          typeof sanitized.searchTime === "number" ? sanitized.searchTime : undefined;
        const notices = sanitizeSearchNotices(response.notices);
        const resultText = JSON.stringify(withNoticeMessages(sanitized, notices));
        const decisionsText = formatDecisions(sanitized.decisions);
        const outputText =
          decisionsText === undefined ? resultText : `${resultText}\n\n${decisionsText}`;
        logger.log(`Response prepared with ${outputText.length} characters`);

        const result = {
          content: [
            {
              type: "text" as const,
              text: outputText,
              _meta: {
                searchTime: searchTime,
              },
            },
          ],
        };

        checkpoint("web_search_advanced_complete");
        logger.complete();
        return withStructuredSearchNotices(result, sanitized, notices);
      } catch (error) {
        logger.error(error);
        return formatToolError(error, "web_search_advanced_exa", config?.userProvidedApiKey);
      }
    },
  );
}
