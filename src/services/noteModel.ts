import { createOpenAI } from "@ai-sdk/openai";
import { generateText, stepCountIs, streamText, type ModelMessage, type ToolSet } from "ai";
import {
  PROVIDER_ERROR_CODES,
  asProviderError,
  providerError,
} from "../helpers/providerHttpErrors.js";
import { stripThinkingTags } from "../helpers/stripThinking";
import { compactTranscriptHistory } from "./ai/transcriptHistory";

/**
 * The notes screens' only way to a language model. The main process holds the
 * key and picks the model (src/copilot/main/noteModel.js); this side only
 * writes the request and runs the tools.
 */
export type NoteModelJob = "chat" | "summary" | "title";

const MAX_TOOL_STEPS = 20;
const CHAT_MAX_TOKENS = 4096;
// A thinking model can spend a normal allowance before its first word.
const RETRY_MAX_TOKENS = 25_000;

const ERROR_CONTEXT = { provider: "OpenRouter", surface: "llm" } as const;
const CODES: Record<string, string> = {
  no_key: PROVIDER_ERROR_CODES.KEY_MISSING,
  timeout: PROVIDER_ERROR_CODES.TIMEOUT,
  unreachable: PROVIDER_ERROR_CODES.UNREACHABLE,
};

function failure(reason: string): Error {
  if (reason === "cancelled") return new DOMException("Cancelled", "AbortError");
  return providerError(CODES[reason] ?? PROVIDER_ERROR_CODES.ERROR, ERROR_CONTEXT);
}

/** `fetch` for the AI SDK, answered by the main process. */
async function fetchThroughMain(job: NoteModelJob, init?: RequestInit): Promise<Response> {
  const bridge = window.copilot?.noteModel;
  if (!bridge) throw failure("no_key");
  const id = crypto.randomUUID();
  const cancel = () => void bridge.cancel(id);
  let stop = () => {};
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      const off = bridge.onPart((part) => {
        if (part.id !== id) return;
        if (part.data) controller.enqueue(part.data);
        else {
          stop();
          if (part.error) controller.error(failure(part.error));
          else controller.close();
        }
      });
      stop = () => {
        off();
        init?.signal?.removeEventListener("abort", cancel);
      };
    },
    cancel() {
      stop();
      cancel();
    },
  });
  init?.signal?.addEventListener("abort", cancel, { once: true });
  const reply = await bridge.start({ id, job, body: JSON.parse(String(init?.body)) });
  if (reply.error) {
    stop();
    throw failure(reply.error);
  }
  return new Response(body, { status: reply.status, headers: reply.headers });
}

const modelFor = (job: NoteModelJob) =>
  createOpenAI({
    apiKey: "held-by-the-main-process",
    baseURL: "https://note-model.invalid/v1",
    fetch: (_url, init) => fetchThroughMain(job, init),
  }).chat("copilot");

const classify = (error: unknown) => asProviderError(error, ERROR_CONTEXT);

export type NoteChatChunk =
  | { type: "content"; text: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | {
      type: "tool_result";
      callId: string;
      displayText: string;
      metadata?: Record<string, unknown> | Array<Record<string, unknown>>;
    };

/** Streams one chat turn, running its tools. Ends quietly when `signal` aborts. */
export async function* streamNoteChat(
  messages: Array<{ role: string; content: string }>,
  tools: ToolSet,
  signal: AbortSignal
): AsyncGenerator<NoteChatChunk> {
  const result = streamText({
    model: modelFor("chat"),
    messages: messages as ModelMessage[],
    tools,
    stopWhen: stepCountIs(MAX_TOOL_STEPS),
    prepareStep: ({ messages: step }) => ({ messages: compactTranscriptHistory(step) }),
    abortSignal: signal,
    maxOutputTokens: CHAT_MAX_TOKENS,
    onError: () => {}, // thrown below, from the stream's own error part
  });
  try {
    for await (const chunk of result.fullStream) {
      if (chunk.type === "text-delta") {
        if (chunk.text) yield { type: "content", text: chunk.text };
      } else if (chunk.type === "tool-call") {
        yield {
          type: "tool_call",
          id: chunk.toolCallId,
          name: chunk.toolName,
          arguments: JSON.stringify(chunk.input),
        };
      } else if (chunk.type === "tool-result") {
        const output = chunk.output as unknown;
        const failed = !!output && typeof output === "object" && "error" in output;
        yield {
          type: "tool_result",
          callId: chunk.toolCallId,
          displayText:
            typeof output === "string"
              ? output
              : failed
                ? String((output as { error: unknown }).error)
                : "Done",
          ...(output && typeof output === "object" && !failed
            ? { metadata: output as Record<string, unknown> }
            : {}),
        };
      } else if (chunk.type === "tool-error") {
        // A call the SDK refused (unknown tool, invalid input) never ran.
        const cause = chunk.error;
        yield {
          type: "tool_result",
          callId: chunk.toolCallId,
          displayText: `Error: ${cause instanceof Error ? cause.message : String(cause)}`,
        };
      } else if (chunk.type === "error") {
        throw chunk.error instanceof Error ? chunk.error : new Error(String(chunk.error));
      }
    }
  } catch (error) {
    if (!signal.aborted) throw classify(error);
  }
}

interface CompletionRequest {
  job: "summary" | "title";
  system: string;
  text: string;
  maxTokens?: number;
  /** Refuse a reply cut short: it would replace a longer text with less of it. */
  requireComplete?: boolean;
  signal?: AbortSignal;
}

/** One whole reply. Asks once more, with more room, when thinking used up the allowance. */
export async function completeNote(request: CompletionRequest): Promise<string> {
  const ask = async (maxOutputTokens?: number) => {
    const reply = await generateText({
      model: modelFor(request.job),
      system: request.system,
      prompt: request.text,
      maxOutputTokens,
      abortSignal: request.signal,
    });
    return { text: stripThinkingTags(reply.text).trim(), cut: reply.finishReason === "length" };
  };
  try {
    let reply = await ask(request.maxTokens);
    if (reply.cut && (!reply.text || request.requireComplete)) reply = await ask(RETRY_MAX_TOKENS);
    if (reply.cut && (!reply.text || request.requireComplete)) {
      throw Object.assign(new Error("The model ran out of room before it finished"), {
        messageKey: "notes.actions.errors.outputTruncated",
      });
    }
    return reply.text;
  } catch (error) {
    throw classify(error);
  }
}
