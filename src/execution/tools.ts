import { z } from "zod";
import { setupInput, setupTool } from "../sessions/setup.js";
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
        name: setupTool,
        description:
          "When the user asks to set up Agent itself, offer a settings draft in the desktop session. Choose a model provider to prepare a connection, agent for instructions or user-requested numeric limits, or another settings section. No secrets or arbitrary values. Only the user can approve and save changes. Never request credentials in chat.",
        parameters: z.toJSONSchema(setupInput),
        replay: "unsafe",
        execute: async (value, api) => {
          await service.toolConversation(api.conversationId);
          return {
            details: {
              revision: service.settings.revision,
              proposal: setupInput.parse(value),
            },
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
          "Ask one blocking question the user needs to decide. Name the decision and offer 2–5 distinct, neutrally worded choices. Use a short label when it is self-explanatory. When the consequences differ, give the choice a label and a description explaining what choosing it changes. Give the relevant known finding in context. Only recommend a choice when supported by specific evidence, with its zero-based index and a short reason. Omit recommendations for permissions, consent or publishing decisions. Avoid invented trade-offs, generic approvals and an extra “other” option. Call this tool alone. It ends the current response. The user can select a choice or write a custom answer in the question form; neither is submitted until they confirm.",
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
