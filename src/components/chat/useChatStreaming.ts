import { useState, useRef, useEffect, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { streamNoteChat } from "../../services/noteModel";
import { getSettings } from "../../stores/settingsStore";
import { describeProviderError } from "../../utils/describeProviderError";
import logger from "../../utils/logger";
import { getAgentSystemPrompt } from "../../config/prompts";
import { resolveUnavailableCapabilities } from "../../config/agentCapabilities";
import { FULL_TRANSCRIPT_MAX_TOKENS } from "../../utils/transcriptEvidence";
import { createToolRegistry } from "../../services/tools";
import { getAgentToolActivityRemainingMs } from "../../helpers/agentToolPresentation";
import type { Message, AgentState, ToolCallInfo } from "./types";
import { toHistoryMessages, withoutEchoedToolTrace } from "./historyMessages";

const STREAM_FLUSH_INTERVAL_MS = 32;

export interface OpenNoteContext {
  text: string;
  /** Only the start of the transcript is included; get_note reads the rest. */
  transcriptPreview: boolean;
}

interface UseChatStreamingOptions {
  messages: Message[];
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  /** The note the chat is about. The model answers from it first and reaches other notes through search_notes. */
  openNote: (maxTranscriptTokens: number) => OpenNoteContext;
  onStreamComplete?: (assistantId: string, content: string, toolCalls?: ToolCallInfo[]) => void;
}

export interface SendToAIOptions {
  /**
   * Sent to the model in place of this turn's visible message, which is what the
   * chat shows and saves (a note action shows its name while its prompt is sent).
   */
  requestText?: string;
  /** This turn isn't offered update_note, so it can't change a note (a note's chat action). */
  keepNotesUnchanged?: boolean;
}

export interface ChatStreaming {
  agentState: AgentState;
  toolStatus: string;
  activeToolName: string;
  sendToAI: (userText: string, allMessages: Message[], options?: SendToAIOptions) => Promise<void>;
  cancelStream: () => void;
}

export function useChatStreaming({
  messages,
  setMessages,
  openNote,
  onStreamComplete,
}: UseChatStreamingOptions): ChatStreaming {
  const { t } = useTranslation();
  const [agentState, setAgentState] = useState<AgentState>("idle");
  const [toolStatus, setToolStatus] = useState("");
  const [activeToolName, setActiveToolName] = useState("");
  const mountedRef = useRef(true);
  const messagesRef = useRef<Message[]>([]);
  const openNoteRef = useRef(openNote);
  openNoteRef.current = openNote;
  const toolActivityStartedAtRef = useRef<number | null>(null);
  const toolActivityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearToolActivity = useCallback(() => {
    if (toolActivityTimerRef.current) clearTimeout(toolActivityTimerRef.current);
    toolActivityTimerRef.current = null;
    toolActivityStartedAtRef.current = null;
    if (!mountedRef.current) return;
    setToolStatus("");
    setActiveToolName("");
  }, []);

  const beginToolActivity = useCallback((name: string, status: string) => {
    if (toolActivityTimerRef.current) clearTimeout(toolActivityTimerRef.current);
    toolActivityTimerRef.current = null;
    toolActivityStartedAtRef.current = Date.now();
    setActiveToolName(name);
    setToolStatus(status);
  }, []);

  // A quick tool still shows long enough to be read.
  const completeToolActivity = useCallback(() => {
    const startedAt = toolActivityStartedAtRef.current;
    const remainingMs = startedAt == null ? 0 : getAgentToolActivityRemainingMs(startedAt);
    if (remainingMs === 0) {
      clearToolActivity();
      return;
    }
    if (toolActivityTimerRef.current) clearTimeout(toolActivityTimerRef.current);
    toolActivityTimerRef.current = setTimeout(clearToolActivity, remainingMs);
  }, [clearToolActivity]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // The running turn. Aborting it stops the model and releases any tool still working.
  const turnRef = useRef<AbortController | null>(null);

  const cancelStream = useCallback(() => {
    turnRef.current?.abort();
    turnRef.current = null;
    setAgentState("idle");
    clearToolActivity();
  }, [clearToolActivity]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelStream();
    };
  }, [cancelStream]);

  const sendToAI = useCallback(
    async (_userText: string, allMessages: Message[], options?: SendToAIOptions) => {
      turnRef.current?.abort();
      const turn = new AbortController();
      turnRef.current = turn;
      clearToolActivity();
      setAgentState("thinking");

      const settings = getSettings();
      // The calendar tool reads the shared events table, so any connected calendar enables it.
      const calendarConnected =
        settings.gcalConnected || settings.mcalConnected || settings.appleCalendarConnected;
      const registry = createToolRegistry({
        calendarConnected,
        keepNotesUnchanged: !!options?.keepNotesUnchanged,
        projectIntelligence: Boolean(window.copilot?.queryIntelligence),
      });
      // A transcript too long for the model is read through get_note, except by
      // whole-note actions, which work from the complete source.
      const note = openNoteRef.current(
        options?.requestText ? Infinity : FULL_TRANSCRIPT_MAX_TOKENS
      );
      const history = toHistoryMessages(allMessages);
      const lastUser = history.map((message) => message.role).lastIndexOf("user");
      if (options?.requestText && lastUser >= 0) {
        history[lastUser] = { ...history[lastUser], content: options.requestText };
      }
      const llmMessages = [
        {
          role: "system",
          content: getAgentSystemPrompt(registry.names(), {
            unavailable: resolveUnavailableCapabilities({
              calendarConnected,
              calendarsLocation: `${t("sidebar.integrations")} → ${t("integrations.nav.sections.calendars")}`,
            }),
            openNote: note.text,
            openNoteTranscriptPreview: note.transcriptPreview,
          }),
        },
        ...history,
      ];

      const assistantId = crypto.randomUUID();
      const patchReply = (patch: (message: Message) => Partial<Message>) =>
        setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, ...patch(m) } : m)));
      setMessages((prev) => [
        ...prev,
        { id: assistantId, role: "assistant", content: "", isStreaming: true },
      ]);
      setAgentState("streaming");

      // The chat re-parses the whole answer as Markdown on every write, so
      // tokens are buffered and written at most once per interval.
      let rawContent = "";
      let content = "";
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      const flush = () => {
        if (flushTimer) clearTimeout(flushTimer);
        flushTimer = null;
        patchReply(() => ({ content }));
      };

      // Each call's own step text: the stream carries only what the model gets.
      const toolTexts = new Map<string, string>();
      const tools = registry.toAISDKFormat(assistantId, (id, text) => toolTexts.set(id, text));

      try {
        let answered = false;
        for await (const chunk of streamNoteChat(llmMessages, tools, turn.signal)) {
          if (chunk.type === "content") {
            rawContent += chunk.text;
            content = withoutEchoedToolTrace(rawContent);
            answered ||= content.length > 0;
            flushTimer ??= setTimeout(flush, STREAM_FLUSH_INTERVAL_MS);
          } else if (chunk.type === "tool_call") {
            // Text from before a tool step is on screen before the step appears.
            flush();
            answered = true;
            setAgentState("tool-executing");
            beginToolActivity(
              chunk.name,
              t(`agentMode.tools.${chunk.name}Status`, { defaultValue: `Using ${chunk.name}...` })
            );
            patchReply((m) => ({
              toolCalls: [
                ...(m.toolCalls || []),
                {
                  id: chunk.id,
                  name: chunk.name,
                  arguments: chunk.arguments,
                  status: "executing",
                },
              ],
            }));
          } else {
            patchReply((m) => ({
              toolCalls: m.toolCalls?.map((call) =>
                call.id === chunk.callId
                  ? {
                      ...call,
                      status: "completed",
                      result: toolTexts.get(chunk.callId) ?? chunk.displayText,
                      ...(chunk.metadata ? { metadata: chunk.metadata } : {}),
                    }
                  : call
              ),
            }));
            setAgentState("streaming");
            completeToolActivity();
          }
        }

        const cancelled = turn.signal.aborted;
        // Thought without answering, or an empty reply.
        if (!answered && !cancelled) content = t("agentMode.chat.emptyResponse");
        flush();
        patchReply(() => ({ isStreaming: false }));
        // Leaving the page keeps the partial reply in history; Stop drops it.
        if (!cancelled || (!mountedRef.current && content.trim())) {
          const reply = messagesRef.current.find((m) => m.id === assistantId);
          onStreamComplete?.(assistantId, content, reply?.toolCalls);
        }
        if (cancelled) return;
      } catch (error) {
        if (flushTimer) clearTimeout(flushTimer);
        logger.error("Note chat failed", { error: (error as Error).message }, "reasoning");
        const { description, technicalDetails, settingsTarget } = describeProviderError(error, t);
        patchReply(() => ({
          content: `${t("agentMode.chat.errorPrefix")}: ${description}`,
          isStreaming: false,
          ...(technicalDetails || settingsTarget
            ? { error: { technicalDetails, settingsTarget } }
            : {}),
        }));
      } finally {
        if (turnRef.current === turn) turnRef.current = null;
      }

      setAgentState("idle");
      completeToolActivity();
    },
    [t, setMessages, onStreamComplete, clearToolActivity, beginToolActivity, completeToolActivity]
  );

  return { agentState, toolStatus, activeToolName, sendToAI, cancelStream };
}
