import { cn } from "../lib/utils";
import type { FolderItem } from "../../types/electron";

export const DEFAULT_FOLDER_NAME = "Personal";
export const MEETINGS_FOLDER_NAME = "Meetings";
export const VIDEOS_FOLDER_NAME = "Videos";

const DEFAULT_FOLDER_LABEL_KEYS: Record<string, string> = {
  [DEFAULT_FOLDER_NAME]: "notes.folders.defaults.personal",
  [MEETINGS_FOLDER_NAME]: "notes.folders.defaults.meetings",
  [VIDEOS_FOLDER_NAME]: "notes.folders.defaults.videos",
};

export function defaultFolderDisplayName(
  folder: Pick<FolderItem, "name" | "is_default">,
  t: (key: string) => string
): string {
  if (!folder.is_default) return folder.name;
  const key = DEFAULT_FOLDER_LABEL_KEYS[folder.name];
  return key ? t(key) : folder.name;
}

// Command search accepts either the presented label or the canonical stored
// name, so "meet" and "اجتماع" both find the default Meetings folder.
export function folderMatchesQuery(
  folder: Pick<FolderItem, "name" | "is_default">,
  t: (key: string) => string,
  query: string
): boolean {
  const q = query.toLowerCase();
  return (
    folder.name.toLowerCase().includes(q) ||
    defaultFolderDisplayName(folder, t).toLowerCase().includes(q)
  );
}

export function findDefaultFolder(folders: FolderItem[]): FolderItem | undefined {
  return folders.find((f) => f.name === DEFAULT_FOLDER_NAME && f.is_default);
}

// A finished recording that has a transcript but no AI summary yet offers to
// generate one. Deliberately independent of the open view tab: the callout lives
// in the bottom bar shared by Notes and Transcript, and every detected or
// quick-action meeting starts on the Notes tab, so gating it on the transcript
// view hid the offer exactly when a meeting ended on its own.
export function shouldOfferMeetingSummary({
  isRecording,
  hasTranscriptSegments,
  hasSummary,
  isProcessingAction,
}: {
  isRecording: boolean;
  hasTranscriptSegments: boolean;
  hasSummary: boolean;
  isProcessingAction: boolean;
}): boolean {
  return !isRecording && hasTranscriptSegments && !hasSummary && !isProcessingAction;
}

/** Neutral capsule for note header facts (date + attendees, folder, space). */
export const NOTE_META_CHIP_CLASS = cn(
  "inline-flex h-[26px] items-center gap-2 rounded-full bg-surface-3 px-2.5 text-xs font-medium text-foreground/70",
  "hover:bg-surface-raised hover:text-foreground dark:bg-surface-2 dark:hover:bg-surface-3",
  "cursor-pointer outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-ring/30"
);
