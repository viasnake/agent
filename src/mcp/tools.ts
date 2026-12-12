import { defineExtension } from "@earendil-works/pi-durable";
import { hash } from "../security.js";
import type { McpConfig } from "../config/settings.js";
import type { ToolInfo } from "../execution/protocol.js";
import type { AgentService } from "../app.js";

export function mcpToolName(server: string, tool: string): string {
  return `mcp_${server.replaceAll("-", "")}_${hash(tool).slice(0, 12)}`;
}
export function mcpToolLabel(server: McpConfig, tool: string): string {
  return `${server.name}/${tool}`.slice(0, 300);
}
export function mcpTools(
  service: Pick<
    AgentService,
    "toolConversation" | "sanitize" | "redact" | "mcp"
  >,
  tools: ToolInfo[],
  server: McpConfig,
  sessionId: string,
) {
  return defineExtension({
    name: `mcp-${server.id}-${sessionId}`,
    tools: tools.map((tool) => ({
      name: mcpToolName(server.id, tool.name),
      description: service
        .redact(`[${server.name}/${tool.name}] ${tool.description}`)
        .slice(0, 8000),
      parameters: service.sanitize(tool.parameters),
      replay: "unsafe" as const,
      execute: async (args, api, context) => {
        const id = await service.toolConversation(api.conversationId);
        const result = await service.mcp.call(
          server,
          id,
          tool.name,
          args as Record<string, unknown>,
          context.abortSignal,
        );
        return {
          ...result,
          details: {
            agentMcpToolLabel: service.redact(mcpToolLabel(server, tool.name)),
          },
        };
      },
    })),
  });
}
