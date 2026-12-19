import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useToast } from "../ui/useToast";
import { ConfirmDialog } from "../ui/dialog";
import { PanelResizeHandle } from "../ui/PanelResizeHandle";
import NoteEditor from "./NoteEditor";
import MeetingsRail from "./MeetingsRail";
import MeetingsList from "./MeetingsList";
import { useMeetingsData, usePrivateSpace, type MeetingsSelection } from "./useMeetingsData";
import { useActionProcessing } from "../../hooks/useActionProcessing";
import { useResizableWidth } from "../../hooks/useResizableWidth";
import type { NoteMoveTarget } from "../../hooks/useNoteDragAndDrop";
import type { ActionItem, NoteItem } from "../../types/electron";
import { buildNoteRunInput } from "../../helpers/templatePrompts";
import {
  useSettingsStore,
  selectIsCloudNoteFormattingMode,
  selectPolicyEffectiveSettings,
  selectResolvedNoteFormatting,
} from "../../stores/settingsStore";
import { cn } from "../lib/utils";
import logger from "../../utils/logger";
import {
  parseSeedSegments,
  parseTranscriptSegments,
  speakerlessTranscriptText,
} from "../../utils/parseTranscriptSegments";
import { isExplicitSpeakerCount, resolveExpectedSpeakerCount } from "../../utils/participants";
import {
  buildLlmTranscript,
  buildMeetingContext,
  collectKnownPeople,
  type MeetingIdentity,
} from "../../utils/llmTranscript";
import type { MentionPerson } from "../../utils/mentionMarkdown";
import type { CalendarAttendee, CalendarEvent } from "../../types/calendar";
import {
  useNotes,
  useSpaces,
  useFolders,
  useActiveNote,
  useActiveNoteId,
  useActiveFolderId,
  useActiveContext,
  useIsTreeLoading,
  initializeNotes,
  initializeNotesTree,
  loadFolders,
  setActiveNoteId,
  setActiveContext,
  revealContainer,
  createFolder,
  getNoteFromStore,
} from "../../stores/noteStore";
import {
  useMeetingRecordingStore,
  useIsMeetingMode,
  useIsNarrowWindow,
  startRecording as storeStartRecording,
  stopRecording as storeStopRecording,
  lockSpeaker,
  setSessionDiarizationEnabled,
  setSessionExpectedCount,
} from "../../stores/meetingRecordingStore";
import { startRecordingForNote, useCreateNote } from "../../hooks/useCreateNote";
import { useTeamSpacesCapability } from "../../hooks/useTeamSpacesCapability";
import { useAuth } from "../../hooks/useAuth";
import { usePolicySnapshot, useTranscriptionContextAllowed } from "../../hooks/usePolicy";
import { defaultFolderDisplayName, notesEmptyTitleKey } from "./shared";
import { isRegenerableNoteTitle } from "../../helpers/regenerableNoteTitle";
import { isMeetingAutoEndEligible } from "../../helpers/meetingRecordingSession";
import { handleMeetingRecordingRequest } from "../../helpers/meetingRecordingRequest";
import {
  applyNoteDraftMutation,
  collectPendingNoteWrites,
  documentSaveUpdates,
  enhancedSaveUpdates,
  planNoteTransition,
  shouldCancelPendingSavesForDelete,
  type NoteEditorDraft,
  type PendingDocumentSnapshot,
  type PendingEnhancedSnapshot,
  type PendingNoteWrite,
} from "../../lib/noteEditorPendingSave";

function makeContentHash(content: string): string {
  return String(content.length) + "-" + content.slice(0, 50);
}

function parseNoteParticipants(raw: string | null | undefined): CalendarAttendee[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function draftFromNote(note: NoteItem): NoteEditorDraft {
  return {
    noteId: note.id,
    title: note.title,
    content: note.content,
    enhancedContent: note.enhanced_content ?? null,
  };
}

interface PendingDocumentSave extends PendingDocumentSnapshot {
  readonly timer: ReturnType<typeof setTimeout>;
}

interface PendingEnhancedSave extends PendingEnhancedSnapshot {
  readonly timer: ReturnType<typeof setTimeout>;
}

type PendingSaveReason = "switch" | "overview" | "unmount";

interface PersonalNotesViewProps {
  onOpenSettings?: (section: string) => void;
  meetingRecordingRequest?: {
    noteId: number;
    folderId: number | null;
    event: any;
  } | null;
  onMeetingRecordingRequestHandled?: () => void;
  invitationEntry?: { workspaceId: string; teamIds: string[]; spaceIds: string[] } | null;
  onInvitationEntryHandled?: () => void;
}

// The list's CSS cap: 30% of the view it shares with the note.
function notesListMaxWidth(panel: HTMLElement): number {
  const view = panel.parentElement?.parentElement;
  return Math.floor((view?.clientWidth ?? Infinity) * 0.3);
}

export default function PersonalNotesView({
  onOpenSettings,
  meetingRecordingRequest,
  onMeetingRecordingRequestHandled,
  invitationEntry,
  onInvitationEntryHandled,
}: PersonalNotesViewProps) {
  const isMeetingMode = useIsMeetingMode();
  const isNarrowWindow = useIsNarrowWindow();
  const { t } = useTranslation();
  const notes = useNotes();
  const activeNoteId = useActiveNoteId();
  const isSidePanelLayout = isMeetingMode || (isNarrowWindow && activeNoteId != null);
  const notesListResize = useResizableWidth<HTMLDivElement>({
    storageKey: "notesSidebarWidth",
    edge: "end",
    min: 180,
    max: 420,
    getDragMax: notesListMaxWidth,
  });
  const notesListWidth = notesListResize.width ?? 208;
  const activeFolderId = useActiveFolderId();
  const [isSaving, setIsSaving] = useState(false);
  const [draft, setDraftState] = useState<NoteEditorDraft | null>(null);
  const draftRef = useRef<NoteEditorDraft | null>(null);
  const pendingDocumentRef = useRef<PendingDocumentSave | null>(null);
  const pendingEnhancedRef = useRef<PendingEnhancedSave | null>(null);

  const commitDraft = useCallback((next: NoteEditorDraft | null) => {
    draftRef.current = next;
    setDraftState(next);
  }, []);

  // Conflict-banner Refresh applies an external cloud copy: a queued
  // debounced save would clobber it with the pre-refresh buffer, so the
  // editor cancels pending saves for that note before the copy is applied.
  const cancelPendingSaves = useCallback((noteId: number) => {
    const document = pendingDocumentRef.current;
    if (document?.noteId === noteId) {
      clearTimeout(document.timer);
      pendingDocumentRef.current = null;
    }
    const enhanced = pendingEnhancedRef.current;
    if (enhanced?.noteId === noteId) {
      clearTimeout(enhanced.timer);
      pendingEnhancedRef.current = null;
    }
  }, []);

  // Conflict-banner Keep saves the note's pending edits before advancing the
  // base. They stay pending until written, so a failed save is retried by its
  // own timer and the draft is never replaced by the store copy meanwhile.
  const savePendingNow = useCallback(async (noteId: number) => {
    const document =
      pendingDocumentRef.current?.noteId === noteId ? pendingDocumentRef.current : null;
    const enhanced =
      pendingEnhancedRef.current?.noteId === noteId ? pendingEnhancedRef.current : null;
    for (const write of collectPendingNoteWrites(document, enhanced)) {
      const result = await window.electronAPI.updateNote(write.noteId, write.updates);
      if (!result?.success) throw new Error(result?.error ?? "Note save failed");
    }
    // Retire only the saves just written; an edit made meanwhile stays pending.
    if (document && pendingDocumentRef.current === document) {
      clearTimeout(document.timer);
      pendingDocumentRef.current = null;
    }
    if (enhanced && pendingEnhancedRef.current === enhanced) {
      clearTimeout(enhanced.timer);
      pendingEnhancedRef.current = null;
    }
  }, []);

  const takePendingSnapshots = useCallback((): {
    document: PendingDocumentSnapshot | null;
    enhanced: PendingEnhancedSnapshot | null;
  } => {
    const document = pendingDocumentRef.current;
    const enhanced = pendingEnhancedRef.current;

    if (document) clearTimeout(document.timer);
    if (enhanced) clearTimeout(enhanced.timer);
    pendingDocumentRef.current = null;
    pendingEnhancedRef.current = null;

    return { document, enhanced };
  }, []);

  const persistPendingWrites = useCallback(
    (writes: PendingNoteWrite[], reason: PendingSaveReason) => {
      for (const write of writes) {
        void window.electronAPI.updateNote(write.noteId, write.updates).catch((err: unknown) => {
          logger.warn(
            `Failed to flush note before ${reason}`,
            { error: (err as Error).message },
            "notes"
          );
        });
      }
    },
    []
  );

  const flushPendingSaves = useCallback(
    (reason: PendingSaveReason) => {
      const pending = takePendingSnapshots();
      persistPendingWrites(collectPendingNoteWrites(pending.document, pending.enhanced), reason);
    },
    [persistPendingWrites, takePendingSnapshots]
  );

  const transitionToNote = useCallback(
    (nextNote: NoteItem | null, reason: Extract<PendingSaveReason, "switch" | "overview">) => {
      const pending = takePendingSnapshots();
      const transition = planNoteTransition(nextNote, pending.document, pending.enhanced);
      persistPendingWrites(transition.writes, reason);
      commitDraft(transition.nextDraft);
    },
    [commitDraft, persistPendingWrites, takePendingSnapshots]
  );
  const { toast } = useToast();
  const policyState = usePolicySnapshot();
  const noteFormatting = useSettingsStore(
    useShallow((settings) => {
      const effectiveSettings = selectPolicyEffectiveSettings(settings, policyState);
      return {
        isCloudMode: selectIsCloudNoteFormattingMode(effectiveSettings),
        modelId: selectResolvedNoteFormatting(effectiveSettings).model,
      };
    })
  );
  const isCloudMode = noteFormatting.isCloudMode;
  const effectiveModelId = noteFormatting.modelId;
  const { isSignedIn, user } = useAuth();
  const teamSpacesAvailable = useTeamSpacesCapability(isSignedIn);
  const isTreeLoading = useIsTreeLoading();

  const isTranscribing = useMeetingRecordingStore((s) => s.isRecording);
  const diarizationSessionId = useMeetingRecordingStore((s) => s.diarizationSessionId);
  const recordingNoteId = useMeetingRecordingStore((s) => s.recordingNoteId);
  const sessionDiarizationEnabled = useMeetingRecordingStore((s) => s.sessionDiarizationEnabled);
  const sessionExpectedCount = useMeetingRecordingStore((s) => s.sessionExpectedCount);
  const userTouchedStepper = useMeetingRecordingStore((s) => s.userTouchedStepper);
  const meetingRecordingAllowed = useTranscriptionContextAllowed("meeting");

  const spaces = useSpaces();
  const folders = useFolders();
  const activeContext = useActiveContext();
  const privateSpace = usePrivateSpace();
  const [selection, setSelection] = useState<MeetingsSelection>("all");
  // A note opened from elsewhere (notification, link) can sit in another project: follow it.
  // Built-in folders (Personal, Meetings, Videos) are hidden: they read as Uncategorized.
  useEffect(() => {
    const id = activeContext?.folderId;
    if (id == null) return;
    const folder = folders.find((f) => f.id === id);
    if (folder) setSelection(folder.is_default ? "none" : id);
  }, [activeContext?.folderId, folders]);
  const meetingsData = useMeetingsData(privateSpace, selection);
  const handleSelect = (next: MeetingsSelection) => {
    setSelection(next);
    setActiveNoteId(null);
    if (privateSpace) setActiveContext(privateSpace.id, typeof next === "number" ? next : null);
  };
  const selectionTitle =
    selection === "all"
      ? "All meetings"
      : selection === "none"
        ? "Uncategorized"
        : (folders.find((f) => f.id === selection)?.name ?? "Project");

  useEffect(() => {
    initializeNotesTree();
  }, []);


  // The acceptance modal starts a sync before navigating here. Once the first
  // space the invitation granted (directly or via a team) appears in the local
  // mirror, take the user to it instead of leaving the newly shared content
  // hidden behind Personal.
  useEffect(() => {
    if (!invitationEntry) return;
    const invitedTeamIds = new Set(invitationEntry.teamIds);
    const invitedSpaceIds = new Set(invitationEntry.spaceIds);
    // Workspace owners/admins receive implicit access, so their invitation
    // may enumerate no grants at all. In that case, open the first accessible
    // team space belonging to the accepted workspace.
    const anyGrant = invitedTeamIds.size === 0 && invitedSpaceIds.size === 0;
    const invitedSpace = spaces.find(
      (space) =>
        space.kind === "team" &&
        space.workspace_id === invitationEntry.workspaceId &&
        space.cloud_space_id != null &&
        (anyGrant ||
          invitedSpaceIds.has(space.cloud_space_id) ||
          space.teams.some((team) => invitedTeamIds.has(team.id)))
    );
    if (!invitedSpace) return;

    setActiveNoteId(null);
    revealContainer(invitedSpace.id, null);
    setActiveContext(invitedSpace.id, null);
    onInvitationEntryHandled?.();
  }, [invitationEntry, onInvitationEntryHandled, spaces]);


  const activeNote = useActiveNote();

  // Derive folder name and calendar event name for the metadata chips
  const activeFolderName = useMemo(() => {
    if (!activeNote?.folder_id) return null;
    const folder = folders.find((f) => f.id === activeNote.folder_id);
    return folder ? defaultFolderDisplayName(folder, t) : null;
  }, [activeNote?.folder_id, folders, t]);

  // The editor's move-to-folder chip only offers folders in the note's own
  // space; cross-space moves change the audience and need an explicit confirm.
  const editorFolders = useMemo(
    () => (activeNote ? folders.filter((f) => f.space_id === activeNote.space_id) : folders),
    [activeNote, folders]
  );

  // The linked event's stored row, tagged with the id it was looked up for so a
  // stale lookup never shows against another link.
  const [linkedEventLookup, setLinkedEventLookup] = useState<{
    id: string;
    event: CalendarEvent | null;
  } | null>(null);
  const linkedEventId = activeNote?.calendar_event_id || null;
  useEffect(() => {
    if (!linkedEventId) return;
    let cancelled = false;
    window.electronAPI.gcalGetEvent?.(linkedEventId).then((result) => {
      if (!cancelled) {
        setLinkedEventLookup({ id: linkedEventId, event: result?.success ? result.event : null });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [linkedEventId]);
  const linkedEvent = !linkedEventId
    ? null
    : linkedEventLookup?.id === linkedEventId
      ? linkedEventLookup.event
      : undefined;
  const calendarEventName = linkedEvent?.summary ?? null;

  const startRecording = useCallback(() => startRecordingForNote(activeNote ?? null), [activeNote]);

  const stopRecording = useCallback(async () => {
    await storeStopRecording();
  }, []);

  useEffect(() => {
    const currentDraft = draftRef.current;

    if (!activeNote) {
      // Space/folder activation shows its overview by clearing activeNoteId.
      if (currentDraft || pendingDocumentRef.current || pendingEnhancedRef.current) {
        transitionToNote(null, "overview");
      }
      return;
    }

    if (!currentDraft || activeNote.id !== currentDraft.noteId) {
      // Captured writes retain the old owner while the complete next draft is
      // installed atomically.
      transitionToNote(activeNote, "switch");
      return;
    }

    const hasPendingLocalSave =
      pendingDocumentRef.current?.noteId === activeNote.id ||
      pendingEnhancedRef.current?.noteId === activeNote.id;
    if (!hasPendingLocalSave) {
      // External update (e.g. AI chat tool) — replace the complete draft only
      // when it has no local save pending.
      commitDraft(draftFromNote(activeNote));
    }
  }, [activeNote, commitDraft, transitionToNote]);

  // A save leaves the draft behind any store update it held off (see the
  // effect above). Once nothing is pending for the note, the draft takes the
  // saved row: fields the save did not write carry what a pull or ack applied.
  const resyncDraftAfterSave = useCallback(
    (noteId: number, saved: NoteItem | undefined) => {
      if (
        !saved ||
        saved.id !== noteId ||
        draftRef.current?.noteId !== noteId ||
        pendingDocumentRef.current?.noteId === noteId ||
        pendingEnhancedRef.current?.noteId === noteId
      )
        return;
      commitDraft(draftFromNote(saved));
    },
    [commitDraft]
  );

  const scheduleDocumentSave = useCallback(
    (
      snapshot: NoteEditorDraft,
      edits: Pick<PendingDocumentSnapshot, "contentEdited" | "clearContent">
    ) => {
      void window.electronAPI.discardNoteUndo?.(snapshot.noteId);
      const current = pendingDocumentRef.current;
      if (current) clearTimeout(current.timer);

      const pending: PendingDocumentSave = {
        noteId: snapshot.noteId,
        title: snapshot.title,
        content: snapshot.content,
        ...edits,
        timer: setTimeout(async () => {
          if (pendingDocumentRef.current !== pending) return;
          pendingDocumentRef.current = null;
          setIsSaving(true);
          try {
            const result = await window.electronAPI.updateNote(
              pending.noteId,
              documentSaveUpdates(pending)
            );
            if (result?.success) resyncDraftAfterSave(pending.noteId, result.note);
          } catch (err) {
            logger.warn("Failed to save note", { error: (err as Error).message }, "notes");
          } finally {
            setIsSaving(false);
          }
        }, 1000),
      };
      pendingDocumentRef.current = pending;
    },
    [resyncDraftAfterSave]
  );

  const scheduleEnhancedSave = useCallback(
    (snapshot: NoteEditorDraft) => {
      void window.electronAPI.discardNoteUndo?.(snapshot.noteId);
      const current = pendingEnhancedRef.current;
      if (current) clearTimeout(current.timer);

      const pending: PendingEnhancedSave = {
        noteId: snapshot.noteId,
        enhancedContent: snapshot.enhancedContent,
        timer: setTimeout(async () => {
          if (pendingEnhancedRef.current !== pending) return;
          pendingEnhancedRef.current = null;
          setIsSaving(true);
          try {
            const result = await window.electronAPI.updateNote(
              pending.noteId,
              enhancedSaveUpdates(pending)
            );
            if (result?.success) resyncDraftAfterSave(pending.noteId, result.note);
          } catch (err) {
            logger.warn(
              "Failed to save enhanced note content",
              { error: (err as Error).message },
              "notes"
            );
          } finally {
            setIsSaving(false);
          }
        }, 1000),
      };
      pendingEnhancedRef.current = pending;
    },
    [resyncDraftAfterSave]
  );

  const handleTitleChange = useCallback(
    (sourceNoteId: number, title: string) => {
      const next = applyNoteDraftMutation(draftRef.current, {
        sourceNoteId,
        field: "title",
        value: title,
      });
      if (!next) return;
      commitDraft(next);
      // A title edit before the save fires shares that save, so it keeps an
      // edit or a clear of the notes; on its own it writes only the title.
      const pending =
        pendingDocumentRef.current?.noteId === next.noteId ? pendingDocumentRef.current : null;
      scheduleDocumentSave(next, {
        contentEdited: pending?.contentEdited ?? false,
        clearContent: pending?.clearContent ?? false,
      });
    },
    [commitDraft, scheduleDocumentSave]
  );

  const handleContentChange = useCallback(
    (sourceNoteId: number, content: string) => {
      const next = applyNoteDraftMutation(draftRef.current, {
        sourceNoteId,
        field: "content",
        value: content,
      });
      if (!next) return;
      commitDraft(next);
      scheduleDocumentSave(next, { contentEdited: true, clearContent: !content.trim() });
    },
    [commitDraft, scheduleDocumentSave]
  );

  const handleEnhancedContentChange = useCallback(
    (sourceNoteId: number, content: string) => {
      const next = applyNoteDraftMutation(draftRef.current, {
        sourceNoteId,
        field: "enhancedContent",
        value: content,
      });
      if (!next) return;
      commitDraft(next);
      scheduleEnhancedSave(next);
    },
    [commitDraft, scheduleEnhancedSave]
  );

  useEffect(() => {
    return () => flushPendingSaves("unmount");
  }, [flushPendingSaves]);

  const { createNote, createNoteIn } = useCreateNote();

  const privateSpaceId = useMemo(
    () => spaces.find((s) => s.kind === "private")?.id ?? null,
    [spaces]
  );


  const [deleteNoteTarget, setDeleteNoteTarget] = useState<NoteItem | null>(null);

  const handleDelete = useCallback(
    (id: number) => {
      const note = notes.find((n) => n.id === id) ?? null;
      setDeleteNoteTarget(note ?? ({ id } as NoteItem));
    },
    [notes]
  );

  const confirmDeleteNote = useCallback(async () => {
    if (!deleteNoteTarget) return;
    const { id } = deleteNoteTarget;
    if (shouldCancelPendingSavesForDelete(draftRef.current?.noteId ?? null, id)) {
      cancelPendingSaves(id);
    }
    await window.electronAPI.deleteNote(id);
    setDeleteNoteTarget(null);
  }, [deleteNoteTarget, cancelPendingSaves]);

  const handleMoveNote = useCallback(
    async (noteId: number, target: NoteMoveTarget) => {
      await window.electronAPI.updateNote(noteId, {
        folder_id: target.folderId,
        space_id: target.spaceId,
      });
      if (noteId === activeNoteId) {
        setActiveContext(target.spaceId, target.folderId);
        revealContainer(target.spaceId, target.folderId);
      }
    },
    [activeNoteId]
  );

  const handleMoveToFolder = useCallback(
    async (noteId: number, folderId: number) => {
      const folder = folders.find((f) => f.id === folderId);
      if (!folder) return;
      await handleMoveNote(noteId, { spaceId: folder.space_id, folderId });
    },
    [folders, handleMoveNote]
  );

  const handleCreateFolderAndMove = useCallback(
    async (noteId: number, folderName: string) => {
      const spaceId = getNoteFromStore(noteId)?.space_id ?? privateSpaceId;
      if (spaceId == null) return;
      const result = await createFolder(folderName, spaceId);
      if (result.success && result.folder) {
        await handleMoveToFolder(noteId, result.folder.id);
      } else if (result.error) {
        toast({
          title: t("notes.folders.couldNotCreate"),
          description: result.error,
          variant: "destructive",
        });
      }
    },
    [privateSpaceId, handleMoveToFolder, toast, t]
  );

  const {
    state: actionProcessingState,
    actionName,
    progress: actionProgress,
    runAction,
    cancel: cancelAction,
  } = useActionProcessing(activeNoteId ?? null);

  const activeNoteRawTranscript = activeNote?.transcript || "";
  const activeDraft = draft?.noteId === activeNote?.id ? draft : null;
  const editorNote = activeNote
    ? {
        ...activeNote,
        title: activeDraft ? activeDraft.title : activeNote.title,
        content: activeDraft ? activeDraft.content : activeNote.content,
        enhanced_content: activeDraft
          ? activeDraft.enhancedContent
          : (activeNote.enhanced_content ?? null),
      }
    : null;
  const editorEnhancedContent = editorNote?.enhanced_content ?? null;

  const isEnhancementStale = useMemo(() => {
    if (!editorEnhancedContent || !activeNote?.enhanced_at_content_hash) return false;
    const currentHash = makeContentHash(`${editorNote?.content ?? ""}\n${activeNoteRawTranscript}`);
    return currentHash !== activeNote.enhanced_at_content_hash;
  }, [
    activeNote?.enhanced_at_content_hash,
    activeNoteRawTranscript,
    editorEnhancedContent,
    editorNote?.content,
  ]);

  const handleExportNote = useCallback(
    async (format: "md" | "txt") => {
      if (!activeNoteId) return;
      await window.electronAPI.exportNote(activeNoteId, format);
    },
    [activeNoteId]
  );

  const handleExportTranscript = useCallback(
    async (format: "txt" | "srt" | "json" | "md") => {
      if (!activeNoteId) return;
      await window.electronAPI.exportTranscript(activeNoteId, format);
    },
    [activeNoteId]
  );

  useEffect(() => {
    if (!meetingRecordingRequest || activeNoteId !== meetingRecordingRequest.noteId) return;
    const note = activeNote?.id === meetingRecordingRequest.noteId ? activeNote : null;
    const seedSegments = parseSeedSegments(note?.transcript);
    void handleMeetingRecordingRequest({
      args: {
        noteId: meetingRecordingRequest.noteId,
        noteTitle: note?.title ?? null,
        folderId: note ? note.folder_id : (meetingRecordingRequest.folderId ?? null),
        seedSegments,
        diarizationEnabled:
          note?.diarization_enabled == null ? null : note.diarization_enabled === 1,
        expectedCount: resolveExpectedSpeakerCount(note),
        expectedCountIsExplicit: isExplicitSpeakerCount(note?.expected_speaker_count),
        // Requests come from meeting detection, so a note that hasn't loaded
        // yet is still a meeting note.
        autoEndEligible: note ? isMeetingAutoEndEligible(note) : true,
      },
      startRecording: storeStartRecording,
      restoreFromMeetingMode: async () => {
        await window.electronAPI?.restoreFromMeetingMode?.();
      },
      onHandled: () => onMeetingRecordingRequestHandled?.(),
    }).catch((error) => {
      logger.warn(
        "Failed to handle automatic meeting recording request",
        { error: (error as Error).message },
        "meeting"
      );
    });
  }, [meetingRecordingRequest, activeNoteId, activeNote, onMeetingRecordingRequestHandled]);

  // Final and periodic transcript persistence live in MeetingRecordingMount /
  // the store — this view can be unmounted when an auto-end stop fires.
  const isActiveNoteRecording = isTranscribing && recordingNoteId === activeNote?.id;

  const runNoteAction = async (action: ActionItem) => {
    if (!editorNote) return;
    const {
      recordingNoteId: liveNoteId,
      transcript: liveTranscript,
      isTranscribing: liveIsTranscribing,
    } = useMeetingRecordingStore.getState();
    const rawTranscript =
      (liveIsTranscribing && liveNoteId === activeNote?.id ? liveTranscript : "") ||
      activeNoteRawTranscript;
    const noteContent = editorNote.content;
    const hasNotes = !!noteContent.trim();
    if (!hasNotes && !rawTranscript) return;
    // Uploads made before their text moved into the transcript keep it as the
    // note's text with no transcript; newer ones whose provider named no
    // speakers store it as segments without any. Either way nothing shows who
    // speaks, so it runs as a plain transcript (#2666).
    const transcriptInContent = !rawTranscript && editorNote.note_type === "upload";
    const segments = parseTranscriptSegments(rawTranscript);
    const speakerlessText = speakerlessTranscriptText(segments);
    const transcriptText = transcriptInContent ? noteContent : (speakerlessText ?? rawTranscript);

    let formattedTranscript = "";
    let meetingContext = "";
    let isMeetingNote = false;
    let hasPlainTranscript = false;
    let knownPeople: MentionPerson[] = [];
    if (transcriptText) {
      const identity: MeetingIdentity = {
        selfName: user?.name?.trim() || null,
        selfEmail: user?.email?.trim() || null,
        participants: parseNoteParticipants(editorNote.participants),
      };
      if (segments.length > 0 && speakerlessText === null) {
        isMeetingNote = true;
        const mappingRows =
          (await window.electronAPI?.getSpeakerMappings?.(editorNote.id).catch(() => [])) || [];
        const speakerMappings: Record<string, string> = {};
        for (const m of mappingRows) speakerMappings[m.speaker_id] = m.display_name;

        const selfLabel = identity.selfName || t("notes.speaker.you");
        meetingContext = buildMeetingContext(identity, selfLabel);
        formattedTranscript = buildLlmTranscript(segments, speakerMappings, selfLabel, t);
        knownPeople = collectKnownPeople(identity, speakerMappings, segments);
      } else {
        // Plain text shows no speakers, so the run gets no Meeting Context: the model
        // can't tell who "I" is, and an invitee list invites guessed owners. The user
        // and the invitees still turn an owner the transcript names into a mention (#2666).
        hasPlainTranscript = true;
        knownPeople = collectKnownPeople(identity, {}, []);
      }
      if (!formattedTranscript) {
        formattedTranscript = transcriptText;
      }
    }

    const { input, fromSummary, material } = buildNoteRunInput(action, {
      summary: editorEnhancedContent,
      notes: transcriptInContent ? "" : noteContent,
      meetingContext,
      transcript: formattedTranscript,
    });
    runAction(action, input, makeContentHash(`${noteContent}\n${rawTranscript}`), {
      isCloudMode,
      modelId: effectiveModelId,
      isMeetingNote,
      hasPlainTranscript,
      knownPeople,
      fromSummary,
      material,
      allowTitleGeneration: isRegenerableNoteTitle(
        editorNote.title,
        [t("notes.list.untitledNote"), t("notes.list.newNote"), t("notes.sidebar.newNote")],
        calendarEventName
      ),
    });
  };

  return (
    <div className="flex h-full">
      <div
        className={cn(
          // A wide list never takes more than 30% of the window, so the note and its chat keep room.
          "max-w-[30%] shrink-0 overflow-hidden transition-[width] duration-300 ease-out",
          // Follows the pointer while it's dragged; the transition is for collapsing.
          notesListResize.isResizing && "transition-none"
        )}
        style={{ width: isSidePanelLayout ? 0 : notesListWidth }}
      >
        <div
          ref={notesListResize.panelRef}
          className="relative max-w-full shrink-0 border-e border-border dark:border-white/10 flex flex-col h-full"
          style={{ width: notesListWidth }}
        >
          <PanelResizeHandle
            edge="end"
            isResizing={notesListResize.isResizing}
            onPointerDown={notesListResize.startResize}
          />
          <MeetingsRail
            space={privateSpace}
            selection={selection}
            onSelect={handleSelect}
            totalCount={meetingsData.totalCount}
            uncategorizedCount={meetingsData.uncategorizedCount}
          />
        </div>
      </div>

      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {editorNote ? (
          <>
            <NoteEditor
              key={editorNote.id}
              note={editorNote}
              onTitleChange={handleTitleChange}
              onContentChange={handleContentChange}
              isSaving={isSaving}
              isRecording={isActiveNoteRecording}
              isProcessing={false}
              recordingAllowed={meetingRecordingAllowed}
              onStartRecording={startRecording}
              onStopRecording={stopRecording}
              onExportNote={handleExportNote}
              onExportTranscript={handleExportTranscript}
              enhancement={
                editorEnhancedContent
                  ? {
                      content: editorEnhancedContent,
                      isStale: isEnhancementStale,
                      onChange: handleEnhancedContentChange,
                    }
                  : undefined
              }
              diarizationSessionId={diarizationSessionId}
              onLiveSpeakerLock={lockSpeaker}
              sessionDiarizationEnabled={sessionDiarizationEnabled}
              sessionExpectedCount={sessionExpectedCount}
              userTouchedStepper={userTouchedStepper}
              onSetSessionDiarizationEnabled={setSessionDiarizationEnabled}
              onSetSessionExpectedCount={setSessionExpectedCount}
              folderName={activeFolderName}
              onDelete={() => handleDelete(editorNote.id)}
              folders={editorFolders}
              onMoveToFolder={handleMoveToFolder}
              onCreateFolderAndMove={handleCreateFolderAndMove}
              onCancelPendingSaves={cancelPendingSaves}
              onFlushPendingSaves={savePendingNow}
              actionProcessingState={actionProcessingState}
              actionName={actionName}
              actionProgress={actionProgress}
              onCancelAction={cancelAction}
              onRunNoteAction={runNoteAction}
            />
          </>
        ) : (
          <MeetingsList
            title={selectionTitle}
            notes={meetingsData.notes}
            loaded={meetingsData.loaded}
            projectOf={selection === "all" ? meetingsData.projectOf : undefined}
            onOpen={setActiveNoteId}
            onStart={createNote}
            onDelete={handleDelete}
          />
        )}
      </div>


      <ConfirmDialog
        open={deleteNoteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteNoteTarget(null);
        }}
        title={t("noteEditor.deleteConfirmTitle")}
        description={
          deleteNoteTarget?.title
            ? t("noteEditor.deleteConfirmDescriptionWithTitle", {
                title: deleteNoteTarget.title,
                defaultValue: `"${deleteNoteTarget.title}" will be permanently deleted and cannot be recovered.`,
              })
            : t("noteEditor.deleteConfirmDescription")
        }
        confirmText={t("noteEditor.deleteConfirm")}
        cancelText={t("common.cancel")}
        variant="destructive"
        onConfirm={() => void confirmDeleteNote()}
      />
    </div>
  );
}
