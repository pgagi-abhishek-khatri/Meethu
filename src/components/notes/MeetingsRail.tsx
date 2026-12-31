import { useState } from "react";
import { Folder, FolderOpen, Plus, Trash2, Video } from "../icons";
import { cn } from "../lib/utils";
import { ConfirmDialog } from "../ui/dialog";
import { useToast } from "../ui/useToast";
import {
  createFolder,
  deleteFolder,
  useFolderCounts,
  useSpaceRootCounts,
} from "../../stores/noteStore";
import { useProjectFolders, type MeetingsSelection } from "./useMeetingsData";
import type { FolderItem, SpaceItem } from "../../types/electron";

function RailItem({
  icon: Icon,
  label,
  count,
  active,
  onClick,
  onDelete,
}: {
  icon: typeof Folder;
  label: string;
  count?: number;
  active: boolean;
  onClick: () => void;
  onDelete?: () => void;
}) {
  return (
    <div
      className={cn(
        "group relative flex h-8 items-center rounded-lg transition-colors duration-150",
        active ? "bg-primary/10 dark:bg-primary/15" : "hover:bg-foreground/5 dark:hover:bg-white/5"
      )}
    >
      <button
        type="button"
        onClick={onClick}
        aria-current={active ? "true" : undefined}
        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <Icon
          size={14}
          className={cn("shrink-0", active ? "text-primary" : "text-foreground/60")}
        />
        <span
          className={cn(
            "flex-1 truncate text-[13px]",
            active ? "font-medium text-foreground" : "text-foreground/85"
          )}
        >
          {label}
        </span>
        {count != null && count > 0 && (
          <span className="text-[11px] tabular-nums text-muted-foreground group-hover:hidden group-focus-within:hidden">
            {count}
          </span>
        )}
      </button>
      {onDelete && (
        <button
          type="button"
          onClick={onDelete}
          aria-label={`Delete ${label}`}
          className="me-1 hidden h-6 w-6 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-destructive/10 hover:text-destructive focus-visible:flex focus-visible:ring-2 focus-visible:ring-primary/40 group-hover:flex"
        >
          <Trash2 size={12} />
        </button>
      )}
    </div>
  );
}

export default function MeetingsRail({
  space,
  selection,
  onSelect,
  totalCount,
  uncategorizedCount,
}: {
  space: SpaceItem | null;
  selection: MeetingsSelection;
  onSelect: (selection: MeetingsSelection) => void;
  totalCount: number | null;
  uncategorizedCount: number | null;
}) {
  const { toast } = useToast();
  const projects = useProjectFolders(space?.id ?? null);
  const folderCounts = useFolderCounts();
  const rootCounts = useSpaceRootCounts();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [toDelete, setToDelete] = useState<FolderItem | null>(null);

  const submit = async () => {
    const trimmed = name.trim();
    setAdding(false);
    setName("");
    if (!trimmed || !space) return;
    const result = await createFolder(trimmed, space.id);
    if (result.success && result.folder) onSelect(result.folder.id);
    else
      toast({
        title: "Could not create project",
        description: result.error,
        variant: "destructive",
      });
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="px-3 pt-4 pb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70 select-none">
        Meetings
      </div>
      <div className="space-y-0.5 px-2">
        <RailItem
          icon={Video}
          label="All meetings"
          count={totalCount ?? undefined}
          active={selection === "all"}
          onClick={() => onSelect("all")}
        />
        <RailItem
          icon={FolderOpen}
          label="Uncategorized"
          count={uncategorizedCount ?? rootCounts[space?.id ?? -1]}
          active={selection === "none"}
          onClick={() => onSelect("none")}
        />
      </div>

      <div className="flex items-center justify-between px-3 pt-5 pb-2">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70 select-none">
          Projects
        </span>
        <button
          type="button"
          onClick={() => setAdding(true)}
          aria-label="New project"
          className="flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-foreground/6 hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <Plus size={12} />
        </button>
      </div>
      <div className="scrollbar-hidden min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
        {projects.map((f) => (
          <RailItem
            key={f.id}
            icon={Folder}
            label={f.name}
            count={folderCounts[f.id]}
            active={selection === f.id}
            onClick={() => onSelect(f.id)}
            onDelete={() => setToDelete(f)}
          />
        ))}
        {adding && (
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => void submit()}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submit();
              if (e.key === "Escape") {
                setAdding(false);
                setName("");
              }
            }}
            placeholder="Project name"
            aria-label="Project name"
            className="h-8 w-full rounded-lg border border-primary/40 bg-background px-2.5 text-[13px] text-foreground outline-none ring-2 ring-primary/20 placeholder:text-muted-foreground/60"
          />
        )}
        {projects.length === 0 && !adding && (
          <p className="px-2.5 py-1 text-[11.5px] leading-relaxed text-muted-foreground">
            Group meetings by client or project. Create one with the + above.
          </p>
        )}
      </div>

      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => !open && setToDelete(null)}
        title={`Delete "${toDelete?.name ?? ""}"?`}
        description={
          toDelete && (folderCounts[toDelete.id] ?? 0) > 0
            ? `This permanently deletes the project and its ${folderCounts[toDelete.id]} meeting${folderCounts[toDelete.id] === 1 ? "" : "s"}. This can't be undone.`
            : "This permanently deletes the empty project."
        }
        confirmText="Delete project"
        cancelText="Cancel"
        variant="destructive"
        onConfirm={() => {
          const target = toDelete;
          setToDelete(null);
          if (!target) return;
          void deleteFolder(target.id).then((r) => {
            if (r.success) {
              if (selection === target.id) onSelect("all");
            } else {
              toast({
                title: "Could not delete project",
                description: r.error,
                variant: "destructive",
              });
            }
          });
        }}
      />
    </div>
  );
}
