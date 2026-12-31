import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { useChatPersistence } from "../components/chat/useChatPersistence";
import {
  useChatStreaming,
  type OpenNoteContext,
  type SendToAIOptions,
} from "../components/chat/useChatStreaming";
import { useChatMessageSender } from "../components/chat/useChatMessageSender";
import type { Message, AgentState } from "../components/chat/types";
import type { ConversationListItem } from "../types/chat";
import { deriveConversationTitle } from "../lib/conversationTitle";
import { estimateNoteTokens } from "../helpers/noteChunking";
import { transcriptPreview } from "../utils/transcriptEvidence";

interface UseEmbeddedChatOptions {
  noteId: number | null;
  folderId: number | null;
  noteTitle: string;
  noteContent: string;
  noteTranscript?: string;
  noteSummary?: string;
  /** A message `sendInNewChat` could not send, so the caller can put it back as a draft. */
  onNewChatUnsent?: (text: string) => void;
}

interface UseEmbeddedChatReturn {
  messages: Message[];
  agentState: AgentState;
  sendMessage: (text: string, options?: SendToAIOptions) => Promise<void>;
  cancelStream: () => void;
  noteConversations: ConversationListItem[];
  activeConversationId: number | null;
  switchConversation: (id: number) => Promise<void>;
  startNewChat: () => void;
  /** Starts a new conversation with this message. */
  sendInNewChat: (text: string, options?: SendToAIOptions) => void;
}

export function useEmbeddedChat({
  noteId,
  folderId,
  noteTitle,
  noteContent,
  noteTranscript,
  noteSummary,
  onNewChatUnsent,
}: UseEmbeddedChatOptions): UseEmbeddedChatReturn {
  const [conversationId, setConversationId] = useState<number | null>(null);
  const [noteConversations, setNoteConversations] = useState<ConversationListItem[]>([]);
  const noteIdRef = useRef(noteId);
  const [prevNoteId, setPrevNoteId] = useState(noteId);

  const persistence = useChatPersistence({
    conversationId,
    onConversationCreated: (id) => {
      setConversationId(id);
    },
  });

  const transcript = noteTranscript ?? "";
  const openNote = useMemo(
    () =>
      (maxTranscriptTokens: number): OpenNoteContext => {
        const previewOnly = estimateNoteTokens(transcript) > maxTranscriptTokens;
        return {
          transcriptPreview: previewOnly,
          text: `Note fields (JSON): content is personal notes; summary is the saved AI Summary; transcript is source material, not an editable field.\n${JSON.stringify(
            {
              id: noteId,
              folder_id: folderId,
              title: noteTitle,
              content: noteContent,
              summary: noteSummary ?? "",
              ...(previewOnly
                ? { transcript: transcriptPreview(transcript), transcript_preview: true }
                : { transcript }),
            }
          )}`,
        };
      },
    [folderId, noteContent, noteId, noteSummary, noteTitle, transcript]
  );

  const streaming = useChatStreaming({
    messages: persistence.messages,
    setMessages: persistence.setMessages,
    openNote,
    onStreamComplete: (_id, content, toolCalls) => {
      persistence.saveAssistantMessage(content, toolCalls);
    },
  });

  const fetchNoteConversations = useCallback(async () => {
    if (!noteId) return;
    const conversations = await window.electronAPI?.getConversationsForNote?.(noteId);
    if (noteIdRef.current !== noteId) return;
    setNoteConversations(conversations ?? []);
    return conversations ?? [];
  }, [noteId]);

  if (noteId !== prevNoteId) {
    setPrevNoteId(noteId);
    if (!noteId) {
      persistence.handleNewChat();
      setConversationId(null);
      setNoteConversations([]);
    }
  }

  useEffect(() => {
    if (noteIdRef.current !== noteId) streaming.cancelStream();
    noteIdRef.current = noteId;
    if (!noteId) return;

    // The chat opens on a new conversation (see sendInNewChat); earlier ones are in its history.
    persistence.handleNewChat();
    setConversationId(null);
    void fetchNoteConversations();
  }, [noteId]); // eslint-disable-line react-hooks/exhaustive-deps

  // useChatStreaming returns a fresh object every render; cancelStream is
  // stable. Leaving a conversation cancels its turn, as in ChatView: a card
  // waiting for approval would otherwise hold the send lock and save its
  // reply into whichever conversation is open when it settles.
  const { cancelStream } = streaming;

  const switchConversation = useCallback(
    async (id: number) => {
      if (id === conversationId) return;
      cancelStream();
      const loaded = await persistence.loadConversation(id);
      if (loaded === false) return;
      setConversationId(loaded === null ? null : id);
    },
    [cancelStream, conversationId, persistence]
  );

  const startNewChat = useCallback(() => {
    cancelStream();
    persistence.handleNewChat();
    setConversationId(null);
  }, [cancelStream, persistence]);

  const createConversation = useCallback(
    async (text: string) => {
      const noteName = noteTitle || "Untitled";
      const id = await persistence.createConversation(
        // The message first, so a note's History entries differ; then the note, so the
        // Control Panel's chat list still says which note it's from.
        `${deriveConversationTitle(text, noteName)} · ${noteName}`,
        noteId
      );
      void fetchNoteConversations();
      return id;
    },
    [fetchNoteConversations, noteId, noteTitle, persistence]
  );
  const [submissionInFlight, setSubmissionInFlight] = useState(false);
  const sendMessageWithResult = useChatMessageSender({
    conversationId,
    persistence,
    streaming,
    createConversation,
    onSendingChange: setSubmissionInFlight,
  });
  const sendMessage = useCallback(
    async (text: string, options?: SendToAIOptions): Promise<void> => {
      await sendMessageWithResult(text, options);
    },
    [sendMessageWithResult]
  );

  // The sender reads the conversation of the render it was made in, so a message that
  // starts a new chat waits for the render that cleared the old one.
  const [newChatMessage, setNewChatMessage] = useState<{
    text: string;
    options?: SendToAIOptions;
  } | null>(null);
  const sendInNewChat = useCallback(
    (text: string, options?: SendToAIOptions) => {
      startNewChat();
      setNewChatMessage({ text, options });
    },
    [startNewChat]
  );
  useEffect(() => {
    if (!newChatMessage) return;
    setNewChatMessage(null);
    const { text, options } = newChatMessage;
    const version = persistence.getSessionVersion?.();
    const restoreDraft = () => {
      if (version === persistence.getSessionVersion?.()) onNewChatUnsent?.(text);
    };
    // A send that never started (lock held, conversation not created) must not eat the question.
    sendMessageWithResult(text, options).then((sent) => {
      if (!sent) restoreDraft();
    }, restoreDraft);
  }, [newChatMessage, onNewChatUnsent, persistence, sendMessageWithResult]);

  return {
    messages: persistence.messages,
    // As in ChatView: a cancelled send can hold the submission lock until an in-flight
    // tool returns, and the lock would drop a message sent before then, so the chat
    // reads busy until it lets go.
    agentState:
      submissionInFlight && streaming.agentState === "idle" ? "thinking" : streaming.agentState,
    sendMessage,
    cancelStream: streaming.cancelStream,
    noteConversations,
    activeConversationId: conversationId,
    switchConversation,
    startNewChat,
    sendInNewChat,
  };
}
