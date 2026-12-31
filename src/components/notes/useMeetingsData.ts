import { useEffect, useMemo, useState } from "react";
import {
  ensureContainerLoaded,
  folderContainerKey,
  useFolderCounts,
  useFolders,
  useNotesByContainer,
  useSpaceRootCounts,
} from "../../stores/noteStore";
import type { NoteItem, SpaceItem } from "../../types/electron";
import { useSpaces } from "../../stores/noteStore";
import type { FolderItem } from "../../types/electron";

const LIMIT = 300;

export type MeetingsSelection = "all" | "none" | number;

/** The user's own (private) space: Meethu has no shared spaces. */
export function usePrivateSpace(): SpaceItem | null {
  const spaces = useSpaces();
  return useMemo(() => spaces.find((s) => s.kind === "private") ?? null, [spaces]);
}

/** Folders the user made: the built-in Personal / Meetings / Videos folders are not projects. */
export function useProjectFolders(spaceId: number | null): FolderItem[] {
  const folders = useFolders();
  return useMemo(
    () =>
      folders
        .filter((f) => f.space_id === spaceId && !f.is_default)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [folders, spaceId]
  );
}

/** Notes and counts for the Meetings page: all of them, the unfiled ones, or one project's. */
export function useMeetingsData(space: SpaceItem | null, selection: MeetingsSelection) {
  const folders = useFolders();
  const folderCounts = useFolderCounts();
  const rootCounts = useSpaceRootCounts();
  const byContainer = useNotesByContainer();
  const [spaceNotes, setSpaceNotes] = useState<NoteItem[] | null>(null);

  const spaceFolders = useMemo(
    () => folders.filter((f) => f.space_id === space?.id),
    [folders, space?.id]
  );
  const defaultIds = useMemo(
    () => new Set(spaceFolders.filter((f) => f.is_default).map((f) => f.id)),
    [spaceFolders]
  );
  const names = useMemo(
    () => new Map(spaceFolders.filter((f) => !f.is_default).map((f) => [f.id, f.name])),
    [spaceFolders]
  );

  const wantsSpace = selection === "all" || selection === "none";
  // Home shows this list before any folder was opened, when no store changes with a saved note.
  const [changes, setChanges] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setChanges((n) => n + 1), 400);
    };
    const api = window.electronAPI;
    const offs = [
      api?.onNoteAdded?.(changed),
      api?.onNoteUpdated?.(changed),
      api?.onNoteDeleted?.(changed),
    ];
    return () => {
      clearTimeout(timer);
      for (const off of offs) off?.();
    };
  }, []);
  useEffect(() => {
    if (!space || !wantsSpace) return;
    let stale = false;
    window.electronAPI
      .getSpaceNotes(space.id, LIMIT)
      .then((rows) => !stale && setSpaceNotes(rows ?? []))
      .catch(() => !stale && setSpaceNotes((prev) => prev ?? []));
    return () => {
      stale = true;
    };
    // byContainer changes whenever any note is saved, which keeps the list fresh.
  }, [space, wantsSpace, byContainer, changes]);

  const folderKey = typeof selection === "number" ? folderContainerKey(selection) : null;
  useEffect(() => {
    if (folderKey && byContainer[folderKey] === undefined) void ensureContainerLoaded(folderKey);
  }, [folderKey, byContainer]);

  let notes: NoteItem[] = [];
  let loaded = false;
  if (folderKey) {
    notes = byContainer[folderKey] ?? [];
    loaded = byContainer[folderKey] !== undefined;
  } else if (spaceNotes) {
    loaded = true;
    notes =
      selection === "none"
        ? spaceNotes.filter((n) => n.folder_id == null || defaultIds.has(n.folder_id))
        : spaceNotes;
  }
  notes = [...notes].sort((a, b) => b.updated_at.localeCompare(a.updated_at));

  const sum = (ids: number[]) => ids.reduce((n, id) => n + (folderCounts[id] ?? 0), 0);
  const root = rootCounts[space?.id ?? -1] ?? 0;
  const totalCount = root + sum(spaceFolders.map((f) => f.id));
  const uncategorizedCount = root + sum([...defaultIds]);

  return {
    notes,
    loaded,
    totalCount,
    uncategorizedCount,
    projectOf: (n: NoteItem) => (n.folder_id != null ? (names.get(n.folder_id) ?? null) : null),
  };
}
