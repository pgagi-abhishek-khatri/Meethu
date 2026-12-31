import { create } from "zustand";
import { NOTE_OUTPUT_MAX_TOKENS, NOTHING_TO_SUMMARIZE } from "../helpers/builtinActions";
import { stripThinkingTags } from "../helpers/stripThinking";
import { compileSummaryActionPrompt, compileTemplatePrompt } from "../helpers/templatePrompts";
import { completeNote } from "../services/noteModel";
import { getSettings } from "./settingsStore";
import { appendDictionarySuffix } from "../config/prompts/index";
import { generateNoteTitle } from "../utils/generateTitle";
import { tagActionItemOwners, type MentionPerson } from "../utils/mentionMarkdown";
import type { ActionItem, NoteItem } from "../types/electron";
import type { TechnicalErrorDetailsData } from "../components/ui/useToast";

export type ActionProcessingStatus = "idle" | "processing" | "success";

export interface NoteActionState {
  status: ActionProcessingStatus;
  actionName: string | null;
}

/** What a run overwrote, so Undo can put it back. */
export type NoteSummarySnapshot = Pick<
  NoteItem,
  "enhanced_content" | "enhancement_prompt" | "enhancement_template_id" | "enhanced_at_content_hash"
> & { title?: string; clear_fields?: Array<"enhanced_content"> };

export interface ActionAppliedEvent {
  noteId: number;
  action: ActionItem;
  previous: NoteSummarySnapshot;
}

export interface ActionErrorEvent {
  noteId: number;
  message: string;
  /** Set when the failure has a translatable form; the toast prefers it. */
  messageKey?: string;
  messageParams?: Record<string, string | number>;
  /** Not a failure: the run found nothing to write, so the toast only informs. */
  notice?: boolean;
  settingsTarget?: string;
  technicalDetails?: TechnicalErrorDetailsData;
}

interface ActionProcessingStoreState {
  noteStates: Record<number, NoteActionState>;
  errorEvents: ActionErrorEvent[];
  appliedEvents: ActionAppliedEvent[];
}

// The run a note's in-flight action belongs to. A per-note flag would be reset
// by a new run on the same note and revive the run the user just cancelled.
// Aborting it also stops the run's request.
const activeRuns = new Map<number, AbortController>();
const processingFlags = new Map<number, boolean>();
const successTimers = new Map<number, NodeJS.Timeout>();

const IDLE_STATE: NoteActionState = { status: "idle", actionName: null };

function setNoteState(noteId: number, patch: Partial<NoteActionState>) {
  const { noteStates } = useActionProcessingStore.getState();
  const prev = noteStates[noteId] ?? IDLE_STATE;
  useActionProcessingStore.setState({
    noteStates: { ...noteStates, [noteId]: { ...prev, ...patch } },
  });
}

function clearNoteState(noteId: number) {
  const { noteStates } = useActionProcessingStore.getState();
  const next = { ...noteStates };
  delete next[noteId];
  useActionProcessingStore.setState({ noteStates: next });
}

function pushErrorEvent(event: ActionErrorEvent) {
  const { errorEvents } = useActionProcessingStore.getState();
  useActionProcessingStore.setState({ errorEvents: [...errorEvents, event] });
}

function pushAppliedEvent(event: ActionAppliedEvent) {
  const { appliedEvents } = useActionProcessingStore.getState();
  useActionProcessingStore.setState({ appliedEvents: [...appliedEvents, event] });
}

export const useActionProcessingStore = create<ActionProcessingStoreState>()(() => ({
  noteStates: {},
  errorEvents: [],
  appliedEvents: [],
}));

const emptyReplyError = () =>
  Object.assign(new Error("Model returned no text"), { messageKey: "notes.actions.emptyReply" });

const nothingToSummarizeError = () =>
  Object.assign(new Error("Nothing to summarize"), {
    messageKey: "notes.actions.errors.nothingToSummarize",
    notice: true,
  });

/**
 * Whether the reply is the marker itself, as models wrap it: in a fence or
 * emphasis, or after a short sentence. A summary that only contains it, such as
 * a section a small model answered with the marker, is still a summary.
 */
function isNothingToSummarizeReply(reply: string): boolean {
  const lines = stripThinkingTags(reply)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("```"));
  const last = lines.pop()?.replace(/^[*_`]+|[*_`.!]+$/g, "");
  if (last !== NOTHING_TO_SUMMARIZE) return false;
  const lead = lines.join("\n");
  return lead.length <= 200 && !/^(?:#|[-*+]\s|\d+[.)]\s)/m.test(lead);
}

export interface RunActionOptions {
  isMeetingNote?: boolean;
  /** The transcript is plain text, with no speaker segments to label its lines (#2666). */
  hasPlainTranscript?: boolean;
  /** Opt-in so enhancement never renames a note the user has titled. */
  allowTitleGeneration?: boolean;
  /** People whose names in generated action-item owners become mention tags. */
  knownPeople?: MentionPerson[];
  /** An action's input is the note's AI summary rather than its notes and transcript. */
  fromSummary?: boolean;
}

/**
 * Start processing an action on a note. Runs in the background — survives
 * component unmounts and navigation so the user can switch notes mid-action.
 */
export function runBackgroundAction(
  noteId: number,
  noteContent: string,
  contentHash: string,
  action: ActionItem,
  options: RunActionOptions,
  actionFailed: string
): void {
  if (processingFlags.get(noteId)) return;

  const settings = getSettings();
  const run = new AbortController();
  activeRuns.set(noteId, run);
  const isCancelled = () => run.signal.aborted;
  processingFlags.set(noteId, true);
  setNoteState(noteId, { status: "processing", actionName: action.name });

  (async () => {
    try {
      // Only summary actions reach the runner; chat actions run in the note chat.
      const editsSummary = action.kind === "action";
      // A summary action with no summary yet writes a first one, like a template.
      const rewritesSummary = editsSummary && !!options.fromSummary;
      const instructions = editsSummary
        ? compileSummaryActionPrompt(action, {
            fromSummary: !!options.fromSummary,
            isMeetingNote: options.isMeetingNote,
            hasPlainTranscript: options.hasPlainTranscript,
          })
        : compileTemplatePrompt(action, {
            isMeetingNote: options.isMeetingNote,
            hasPlainTranscript: options.hasPlainTranscript,
          });
      const systemPrompt = appendDictionarySuffix(
        instructions,
        // Any transcript is speech-to-text, which misspells names.
        options.isMeetingNote || options.hasPlainTranscript ? settings.customDictionary : undefined,
        settings.uiLanguage
      );
      const enhanced = await completeNote({
        job: "summary",
        system: systemPrompt,
        text: noteContent,
        // A rewrite repeats a summary written under NOTE_OUTPUT_MAX_TOKENS, plus its edit.
        maxTokens: rewritesSummary ? 2 * NOTE_OUTPUT_MAX_TOKENS : NOTE_OUTPUT_MAX_TOKENS,
        requireComplete: rewritesSummary,
        signal: run.signal,
      });

      // A blank result must not be saved as the note's summary.
      if (!enhanced.trim()) {
        throw emptyReplyError();
      }
      // Only greetings or filler: say so rather than save that as the summary.
      if (isNothingToSummarizeReply(enhanced)) {
        throw nothingToSummarizeError();
      }

      if (isCancelled()) return;

      let title: string | undefined;
      if (!editsSummary && options.allowTitleGeneration && getSettings().autoGenerateNoteTitle) {
        const generated = await generateNoteTitle(enhanced);
        if (generated) title = generated;
      }

      const before = await window.electronAPI.getNote(noteId);
      if (isCancelled()) return;

      const enhancedContent = options.knownPeople?.length
        ? tagActionItemOwners(enhanced, options.knownPeople)
        : enhanced;
      // A summary action keeps the template the summary was built from. Editing
      // a summary also keeps its material hash; writing one from the material
      // records that material, so later edits to it mark the summary stale.
      const updates: Record<string, string> = !editsSummary
        ? {
            enhanced_content: enhancedContent,
            enhancement_prompt: instructions,
            enhancement_template_id: action.client_id,
            enhanced_at_content_hash: contentHash,
          }
        : options.fromSummary
          ? { enhanced_content: enhancedContent }
          : { enhanced_content: enhancedContent, enhanced_at_content_hash: contentHash };
      if (title) updates.title = title;
      const result = await window.electronAPI.updateNote(noteId, updates);
      if (!result?.success) throw new Error(actionFailed);
      const previousSummary = before?.enhanced_content ?? null;
      pushAppliedEvent({
        noteId,
        action,
        previous: {
          enhanced_content: previousSummary,
          enhancement_prompt: before?.enhancement_prompt ?? null,
          enhancement_template_id: before?.enhancement_template_id ?? null,
          enhanced_at_content_hash: before?.enhanced_at_content_hash ?? null,
          ...(title && before && { title: before.title }),
          // Undoing a first summary is a deliberate clear, so it syncs to every
          // device; a bare blank stays local and the summary would come back.
          ...(!previousSummary?.trim() && { clear_fields: ["enhanced_content"] }),
        },
      });

      setNoteState(noteId, { status: "success", actionName: action.name });

      const timer = setTimeout(() => {
        processingFlags.set(noteId, false);
        clearNoteState(noteId);
        successTimers.delete(noteId);
      }, 600);
      successTimers.set(noteId, timer);
    } catch (err) {
      if (isCancelled()) return;
      processingFlags.set(noteId, false);
      clearNoteState(noteId);
      const message = err instanceof Error ? err.message : actionFailed;
      const { messageKey, messageParams, notice, settingsTarget, technicalDetails } = (err ??
        {}) as {
        messageKey?: string;
        messageParams?: Record<string, string | number>;
        notice?: boolean;
        settingsTarget?: string;
        technicalDetails?: TechnicalErrorDetailsData;
      };
      pushErrorEvent({
        noteId,
        message,
        messageKey,
        messageParams,
        notice,
        settingsTarget,
        technicalDetails,
      });
    } finally {
      if (activeRuns.get(noteId) === run) activeRuns.delete(noteId);
    }
  })();
}

/** Stops the run and its request: nobody should pay for a reply nobody reads. */
export function cancelAction(noteId: number): void {
  activeRuns.get(noteId)?.abort();
  activeRuns.delete(noteId);
  processingFlags.set(noteId, false);
  const timer = successTimers.get(noteId);
  if (timer) {
    clearTimeout(timer);
    successTimers.delete(noteId);
  }
  clearNoteState(noteId);
}

export function consumeErrorEvents(): ActionErrorEvent[] {
  const { errorEvents } = useActionProcessingStore.getState();
  if (errorEvents.length === 0) return [];
  useActionProcessingStore.setState({ errorEvents: [] });
  return errorEvents;
}

export function consumeAppliedEvents(): ActionAppliedEvent[] {
  const { appliedEvents } = useActionProcessingStore.getState();
  if (appliedEvents.length === 0) return [];
  useActionProcessingStore.setState({ appliedEvents: [] });
  return appliedEvents;
}

export function selectNoteActionState(
  state: ActionProcessingStoreState,
  noteId: number | null
): NoteActionState {
  if (noteId == null) return IDLE_STATE;
  return state.noteStates[noteId] ?? IDLE_STATE;
}
