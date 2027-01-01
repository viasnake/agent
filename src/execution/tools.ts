import { z } from "zod";
import {
  setupDraft,
  setupInput,
  setupSummary,
  setupTool,
} from "../sessions/setup.js";
import {
  presentQuestion,
  questionDetails,
  questionInput,
  questionTool,
} from "../sessions/choices.js";
import type { LongCommand } from "./long-command.js";
import { AppError } from "../security.js";
import {
  defineExtension,
  hook,
  ToolTask,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import type { AgentService } from "../app.js";

const startInput = z
  .object({
    command: z.string().min(1).max(64000),
    timeout: z.number().int().min(1).max(3600).optional(),
  })
  .strict();
const commandInput = z.object({ commandId: z.string().uuid() }).strict();
const statusInput = commandInput.extend({
  waitSeconds: z.number().min(0).max(60).optional(),
});

function commandResult(command: ReturnType<LongCommand["snapshot"]>) {
  return {
    output: [
      {
        type: "text" as const,
        text: `Command ID: ${command.id}\nState: ${command.state}${command.exitCode === undefined ? "" : `\nExit code: ${command.exitCode}`}\n${command.output}`,
      },
    ],
    isError:
      command.state === "failed" ||
      command.state === "timed_out" ||
      (command.exitCode !== undefined && command.exitCode !== 0),
  };
}

export function agentTools(service: AgentService) {
  return defineExtension({
    name: "workspace",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (
            !call.parent &&
            (await service.mixedQuestionRound(api.conversationId, context))
          )
            return {
              block:
                "Call request_user_input on its own, with no other tool calls in the same response.",
            };
        },
      }),
    ],
    tools: [
      ...createCodingTools().tools!.map((tool): ToolRegistration => ({
        ...tool,
        replay: "unsafe" as const,
        execute: async (args, api, context) => {
          return service.commands.call(
            api.conversationId,
            tool.name,
            args,
            context.abortSignal,
          );
        },
      })),
      {
        name: "bash_start",
        description:
          "Start a long Bash command in the session directory. Returns a command ID, state, and available output after a short wait. Use bash_status to check it or bash_stop to cancel it. Only one command at a time, with the conversation's execution deadline. While it runs, do not call other workspace or stdio MCP operations. Check the final state before reporting success. The command is stopped when this response ends. No stdin or PTY.",
        parameters: z.toJSONSchema(startInput),
        replay: "unsafe",
        execute: async (value, api, context) => {
          const args = startInput.parse(value);
          return commandResult(
            await service.commands.start(
              api.conversationId,
              args,
              context.abortSignal,
            ),
          );
        },
      },
      {
        name: "bash_status",
        description:
          "Check a command started by bash_start in this response. While running, shows a bounded preview of recent output; after exit, shows the retained tail and exit code. Waits up to waitSeconds (default 10, max 60) if still running.",
        parameters: z.toJSONSchema(statusInput),
        replay: "unsafe",
        execute: async (value, api, context) => {
          const { commandId, waitSeconds } = statusInput.parse(value);
          return commandResult(
            await service.commands.check(
              api.conversationId,
              commandId,
              (waitSeconds ?? 10) * 1000,
              context.abortSignal,
            ),
          );
        },
      },
      {
        name: "bash_stop",
        description:
          "Stop a command started by bash_start in this response and wait for cleanup. Does not undo side effects. Returns the final state if it already exited.",
        parameters: z.toJSONSchema(commandInput),
        replay: "unsafe",
        execute: async (value, api, context) => {
          const { commandId } = commandInput.parse(value);
          return commandResult(
            await service.commands.stop(
              api.conversationId,
              commandId,
              context.abortSignal,
            ),
          );
        },
      },
      {
        name: "inspect_setup",
        description:
          "Inspect Agent's current shared settings when the user asks about setup. Returns configuration flags, provider types, numbered MCP servers, limits and revision. Never returns names, credentials or instruction text. Configured does not imply working. No network or inference test.",
        parameters: z.toJSONSchema(z.object({}).strict()),
        replay: "unsafe",
        execute: async (_, api) => {
          await service.toolConversation(api.conversationId);
          return {
            output: [
              {
                type: "text" as const,
                text: JSON.stringify(setupSummary(service.settings.snapshot())),
              },
            ],
          };
        },
      },
      {
        name: setupTool,
        description:
          "When the user asks to configure Agent, inspect_setup first and pass its revision as baseRevision. Offer one desktop change per response. Use agent with numeric limits, instructions with one short user-requested non-sensitive instruction to append globally, or mcp with an unambiguous existing server number and enabled flag. Never guess a server. Choose a provider target to prepare a connection (chatgpt for ChatGPT OAuth, openai for an API key, amazon-bedrock for an AWS profile). Other targets open the corresponding editor. Never ask for credentials in chat. Only the user's explicit desktop approval saves a change. Do not claim it was applied.",
        parameters: z.toJSONSchema(setupInput),
        replay: "unsafe",
        execute: async (value, api) => {
          await service.toolConversation(api.conversationId);
          return {
            details: setupDraft(value, service.settings.snapshot(), (text) =>
              service.redact(text),
            ),
            output: [
              {
                type: "text" as const,
                text: "管理アプリのセッションに設定案を表示します。ユーザーの確認と保存が必要です。認証情報は設定画面でのみ入力してください。",
              },
            ],
          };
        },
      },
      {
        name: questionTool,
        description:
          "Ask one blocking question. Put shared facts in context once. Offer 2–5 distinct neutral choices, leading with what the user wants to do. Use parallel, short action labels and put the practical result or constraint in description. When useful, put comparable technical names in info (e.g. label: Filter rows immediately, description: Opens with column filters enabled, info: {name: Excel, detail: .xlsx}). Use plain strings for self-explanatory choices. Avoid invented trade-offs, generic approvals and an extra “other” option. Recommend only with specific evidence, a zero-based index and a short reason; never for permissions, consent or publishing. Call alone; this ends the response. Nothing is preselected. The user confirms a choice or a custom answer before submission.",
        parameters: z.toJSONSchema(questionInput),
        replay: "unsafe",
        execute: async (value, api) => {
          await service.toolConversation(api.conversationId);
          const question = questionInput.safeParse(
            service.sanitize(questionInput.parse(value)),
          );
          if (!question.success)
            throw new AppError(400, "質問と重複しない選択肢を指定してください");
          const prompt = presentQuestion(question.data);
          return {
            details: question.data,
            output: [
              {
                type: "text" as const,
                text: prompt.question + "\n" + questionDetails(prompt),
              },
            ],
            control: { terminate: true },
          };
        },
      },
    ],
  });
}
