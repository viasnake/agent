import {
  defineExtension,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { awaitWithContext } from "@earendil-works/chord/context";
import { z } from "zod";
import { sourceQuery } from "./project-sources.js";
import { adoptInput, projectReportInput, teamInput } from "./projects.js";
import type { AgentService } from "./service.js";

export function projectTools(service: AgentService) {
  function tool<T extends z.ZodType>(
    name: string,
    description: string,
    schema: T,
    run: (
      id: ConversationId,
      input: z.infer<T>,
      signal: AbortSignal,
    ) => Promise<unknown>,
  ) {
    return {
      name,
      description,
      parameters: z.toJSONSchema(schema),
      replay: ["project_status", "project_review", "project_sources"].includes(
        name,
      )
        ? ("safe" as const)
        : ("unsafe" as const),
      execute: async (
        value: unknown,
        api: { conversationId: ConversationId },
        context: Parameters<typeof awaitWithContext>[1],
      ) => {
        const data = await awaitWithContext(
          run(
            api.conversationId,
            schema.parse(value),
            context.abortSignal ?? new AbortController().signal,
          ),
          context,
        );
        return {
          output: [{ type: "text" as const, text: JSON.stringify(data) }],
        };
      },
    };
  }
  return defineExtension({
    name: "project-supervision",
    tools: [
      tool(
        "project_status",
        "Get the current directive revision, brief, progress and team results. Read at the start of a project response and after steering. Use previousWork as background only. Recheck any affected proposals and test results at the current revision.",
        z.object({}).strict(),
        async (id) => service.team.read(await service.projectOwner(id)),
      ),
      tool(
        "project_team",
        "Delegate independent responsibilities to concurrent specialists. Give each a role and an outcome. They can investigate the same repository and test competing multi-file proposals against a pinned commit. Omit repository for document, analysis, or review tasks and supply necessary source material in context. Returns reports and actual check results for synthesis. Retry a failed role alone when useful.",
        teamInput,
        (id, input, signal) => service.delegateProject(id, input, signal),
      ),
      tool(
        "project_sources",
        "Find primary records in this project for a delivery citation. Page backwards using before even for empty pages. Read a specific entryId and continue with nextOffset to inspect long output.",
        sourceQuery,
        (id, input) => service.projectSources(id, input),
      ),
      tool(
        "project_report",
        "Write the summary for the person who made the request, in their language. Describe the concrete result or blocker in a short sentence. Keep commands, raw output and handoffs out of the summary. Give the next concrete action in nextStep when known. For delivered, put the requested text, analysis or document in deliverable (Markdown), and explain how the result was checked in evidence. Export the selected patch if relevant. In files list only the exact outputs/ paths that are final deliverables for this request, in order of importance. Use sources with entryId and a verbatim quote from project_sources to cite earlier results or long output. A reviewer checks the delivery before publication. Correct revision_requested feedback and resubmit.",
        projectReportInput,
        (id, input, signal) => service.reportProject(id, input, signal),
      ),
      tool(
        "project_review",
        "Read a specialist's exact diff, pinned base, and actual check before selecting an implementation. Compare competing proposals against the requested behavior. Continue at nextOffset when present.",
        adoptInput.extend({
          offset: z.number().int().nonnegative().optional(),
        }),
        async (id, input) => {
          const proposal = await service.team.review(
            await service.projectOwner(id),
            input,
          );
          const offset = input.offset ?? 0,
            end = offset + 16000;
          return {
            ...proposal,
            patch: proposal.patch.slice(offset, end),
            ...(end < proposal.patch.length ? { nextOffset: end } : {}),
          };
        },
      ),
      tool(
        "project_adopt",
        "Select one independently checked proposal for the current instruction and export its exact bytes for use with ordinary Git. Use the returned path, base and tree for authorized integration.",
        adoptInput,
        (id, input, signal) => service.adoptProject(id, input, signal),
      ),
    ],
  });
}
