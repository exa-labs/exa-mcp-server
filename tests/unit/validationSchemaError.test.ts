import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { initializeMcpServer } from "../../src/mcp-handler.js";

const clients: Client[] = [];
let upstream: Server;
let requests = 0;
let failUpstream = false;

async function connect(server: McpServer): Promise<Client> {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);
  return client;
}

beforeAll(async () => {
  upstream = createServer((req, res) => {
    requests += 1;
    req.resume();
    res.writeHead(failUpstream ? 400 : 200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        failUpstream
          ? { error: "Invalid request" }
          : {
              requestId: "test",
              results: [
                {
                  id: "https://example.com",
                  url: "https://example.com",
                  title: "Example",
                  text: "Example page content",
                },
              ],
              statuses: [{ id: "https://example.com", status: "success" }],
            },
      ),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  process.env.EXA_API_BASE_URL = "http://127.0.0.1:" + (upstream.address() as AddressInfo).port;
});

beforeEach(() => {
  requests = 0;
  failUpstream = false;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  vi.restoreAllMocks();
});

afterAll(async () => {
  delete process.env.EXA_API_BASE_URL;
  upstream.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    upstream.close((err) => (err ? reject(err) : resolve())),
  );
});

describe("validation error schemas", () => {
  it.each([
    ["web_search_exa", {}, "query"],
    ["web_search_exa", { query: [] }, "query"],
    ["web_fetch_exa", {}, "urls"],
    ["web_search_advanced_exa", {}, "query"],
  ])("returns the advertised schema for invalid %s arguments %#", async (name, args, field) => {
    const server = new McpServer({ name: "test-server", version: "1.0.0" });
    initializeMcpServer(server, {
      enabledTools: ["web_search_exa", "web_fetch_exa", "web_search_advanced_exa"],
      exaApiKey: "test-key",
    });
    const client = await connect(server);
    const listed = await client.listTools();
    const advertised = listed.tools.find((tool) => tool.name === name)!.inputSchema;

    const result: any = await client.callTool({ name, arguments: args });

    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    const text: string = result.content[0].text;
    expect(text).toContain("Input validation error: Invalid arguments for tool " + name + ":");
    expect(text).toContain(field);
    const marker = "\n\nExpected input schema for " + name + ":\n";
    expect(text).toContain(marker);
    expect(JSON.parse(text.split(marker)[1])).toEqual(advertised);
    expect(requests).toBe(0);
  });

  it("leaves successful calls, upstream errors and unknown tools unchanged", async () => {
    const server = new McpServer({ name: "test-server", version: "1.0.0" });
    initializeMcpServer(server, { enabledTools: ["web_fetch_exa"], exaApiKey: "test-key" });
    const client = await connect(server);

    const ok: any = await client.callTool({
      name: "web_fetch_exa",
      arguments: { urls: ["https://example.com"] },
    });
    expect(ok.isError).not.toBe(true);
    expect(ok.content[0].text).toContain("Example page content");
    expect(ok.content[0].text).not.toContain("Expected input schema");

    failUpstream = true;
    const failed: any = await client.callTool({
      name: "web_fetch_exa",
      arguments: { urls: ["https://example.com"] },
    });
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).not.toContain("Expected input schema");

    const unknown: any = await client.callTool({ name: "missing", arguments: {} });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toContain("Tool missing not found");
    expect(unknown.content[0].text).not.toContain("Expected input schema");
  });
});
