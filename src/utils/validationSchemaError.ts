type RequestHandler = (request: any, extra: any) => Promise<any>;

/**
 * Append the tool's advertised input schema to input validation errors.
 * The original diagnostic is preserved, and all other results are unchanged.
 */
export function attachValidationSchemas(server: any): void {
  // The MCP SDK validates tool arguments internally and exposes no dedicated hook.
  // This is the same handler map used by the server's protocol tests.
  const handlers: Map<string, RequestHandler> | undefined = server?.server?._requestHandlers;
  if (!(handlers instanceof Map)) {
    return;
  }

  const callTool = handlers.get("tools/call");
  const listTools = handlers.get("tools/list");
  if (!callTool || !listTools) {
    return;
  }

  handlers.set("tools/call", async (request: any, extra: any) => {
    const result = await callTool(request, extra);
    const name = request?.params?.name;
    if (typeof name !== "string" || result?.isError !== true || !Array.isArray(result.content)) {
      return result;
    }

    const first = result.content[0];
    if (first?.type !== "text" || typeof first.text !== "string") {
      return result;
    }

    const prefix = `Input validation error: Invalid arguments for tool ${name}:`;
    if (!first.text.startsWith(prefix) && !first.text.startsWith(`MCP error -32602: ${prefix}`)) {
      return result;
    }

    try {
      const listed = await listTools({ method: "tools/list" }, extra);
      const tool = listed?.tools?.find((candidate: any) => candidate.name === name);
      if (!tool?.inputSchema) {
        return result;
      }
      return {
        ...result,
        content: [
          {
            ...first,
            text: `${first.text}\n\nExpected input schema for ${name}:\n${JSON.stringify(tool.inputSchema)}`,
          },
          ...result.content.slice(1),
        ],
      };
    } catch {
      // Never hide the original validation error if the schema cannot be read.
      return result;
    }
  });
}
