import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { searchResponse } from "../../fixtures/exaResponses.js";
import { FakeMcpServer } from "../../helpers/fakeMcpServer.js";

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

async function callWithInput(input: Record<string, unknown>) {
  const { registerWebSearchTool } = await import("../../../src/tools/webSearch.js");
  const server = new FakeMcpServer();
  requestMock.mockResolvedValue(searchResponse);
  registerWebSearchTool(server as any, { exaApiKey: "test-key" });
  const tool = server.getTool("web_search_exa");
  const parsed = z.object(tool.inputSchema as Record<string, z.ZodTypeAny>).parse(input);
  await tool.handler(parsed);
  return requestMock.mock.calls[0][2] as { numResults: number };
}

describe("web_search_exa num_results alias", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("uses num_results when numResults is absent", async () => {
    const request = await callWithInput({ query: "mcp", num_results: 2 });
    expect(request.numResults).toBe(2);
  });

  it("prefers numResults when both are given", async () => {
    const request = await callWithInput({ query: "mcp", numResults: 3, num_results: 7 });
    expect(request.numResults).toBe(3);
  });
});
