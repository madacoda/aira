import { createOpenAI } from "@ai-sdk/openai";
import {
  isStepCount,
  streamText,
  type LanguageModel,
  type ModelMessage,
} from "ai";
import { getEnv, type AppEnv } from "../env";
import { sanitizeTimezone } from "../dates/resolve";
import { runLocalToolOrchestrator } from "./local-agent";
import { buildSystemPrompt } from "./system-prompt";
import { buildReceiptTools, type ReceiptToolDeps } from "./tools";

export function resolveChatModel(env: AppEnv = getEnv()): { provider: string; model: LanguageModel } | null {
  if (env.CHAT_PROVIDER === "ollama") {
    return {
      provider: "ollama",
      model: createOpenAI({ baseURL: env.OLLAMA_BASE_URL, apiKey: "ollama" })(env.OLLAMA_VLM_MODEL),
    };
  }
  // auto / local mode: deterministic local tool orchestrator
  return null;
}

export interface ChatTurnResult {
  mode: "llm_stream" | "local_tools";
  provider: string;
  text: string;
  toolInvocations: Array<{ toolName: string; input: unknown; output: unknown }>;
}

export async function runChatTurn(params: {
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  timezone?: string;
  deps: ReceiptToolDeps;
  env?: AppEnv;
}): Promise<ChatTurnResult> {
  const env = params.env ?? getEnv();
  const tz = sanitizeTimezone(params.timezone, env.DEFAULT_TIMEZONE);
  const deps: ReceiptToolDeps = { ...params.deps, defaultTimezone: tz };
  const resolvedModel = resolveChatModel(env);

  if (!resolvedModel) {
    const lastUser = [...params.messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const history = params.messages.slice(0, -1);
    const local = await runLocalToolOrchestrator(lastUser, deps, history);
    return {
      mode: "local_tools",
      provider: "local-deterministic-tools",
      text: local.text,
      toolInvocations: local.toolInvocations,
    };
  }

  const tools = buildReceiptTools(deps);
  const system = buildSystemPrompt(deps.clock.now(), tz);
  const modelMessages: ModelMessage[] = params.messages.map((m) => ({
    role: m.role,
    content: m.content,
  }));

  const result = streamText({
    model: resolvedModel.model,
    system,
    messages: modelMessages,
    tools,
    stopWhen: isStepCount(5),
    abortSignal: AbortSignal.timeout(45_000),
  });

  const text = await result.text;
  const steps = await result.steps;
  const toolInvocations: Array<{ toolName: string; input: unknown; output: unknown }> = [];
  for (const step of steps) {
    for (const tr of step.toolResults) {
      toolInvocations.push({
        toolName: tr.toolName,
        input: tr.input,
        output: tr.output,
      });
    }
  }

  return {
    mode: "llm_stream",
    provider: resolvedModel.provider,
    text,
    toolInvocations,
  };
}
