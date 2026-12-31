import React from "react";
import { Settings } from "./icons";
import MeethuMark from "./ui/MeethuMark";
import { cn } from "./lib/utils";
import { useControlPanelNavItems, type ControlPanelView } from "./controlPanelNav";
import { useMeetingRecordingStore } from "../stores/meetingRecordingStore";

export type { ControlPanelView };

interface ControlPanelSidebarProps {
  activeView: ControlPanelView;
  onViewChange: (view: ControlPanelView) => void;
  onOpenSettings: () => void;
  updateAction?: React.ReactNode;
}

export default function ControlPanelSidebar({
  activeView,
  onViewChange,
  onOpenSettings,
  updateAction,
}: ControlPanelSidebarProps) {
  const navItems = useControlPanelNavItems();
  const isRecording = useMeetingRecordingStore((s) => s.isRecording);

  return (
    <div className="w-52 h-full shrink-0 flex flex-col bg-surface-window">
      <div
        className="flex h-12 w-full shrink-0 items-center gap-2.5 px-4"
        style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
      >
        {/* no-drag: a drag region swallows hover, and the echo quote tilts when the logo is hovered. */}
        <span
          className="mm-trigger flex h-6 w-6 shrink-0"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        >
          <MeethuMark variant="tile" hover="tilt" title="Meethu" className="h-6 w-6" />
        </span>
        <span className="text-[15px] font-semibold tracking-tight text-foreground">Meethu</span>
      </div>

      <nav className="flex flex-col gap-0.5 px-2 pt-3 pb-2" aria-label="Main">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = activeView === item.id;
          const live = isRecording && item.id === "personal-notes";

          return (
            <button
              key={item.id}
              onClick={() => onViewChange(item.id)}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "group relative flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-start outline-none transition-colors duration-150",
                "focus-visible:ring-2 focus-visible:ring-primary/40",
                isActive
                  ? "bg-primary/10 dark:bg-primary/15"
                  : "hover:bg-foreground/5 dark:hover:bg-white/5 active:bg-foreground/8"
              )}
            >
              {isActive && (
                <span className="absolute start-0 top-2 bottom-2 w-0.5 rounded-full bg-primary" />
              )}
              <Icon
                size={16}
                className={cn(
                  "shrink-0 transition-colors duration-150",
                  isActive
                    ? "text-primary"
                    : "text-foreground/65 group-hover:text-foreground/90 dark:text-foreground/60"
                )}
              />
              <span
                className={cn(
                  "flex-1 text-[13px] transition-colors duration-150",
                  isActive
                    ? "font-medium text-foreground"
                    : "text-foreground/85 group-hover:text-foreground"
                )}
              >
                {item.label}
              </span>
              {live && (
                <span className="relative flex h-2 w-2" aria-label="Recording">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-destructive/60 motion-reduce:hidden" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-destructive" />
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="flex-1" />

      <div className="space-y-1 px-2 pb-3">
        {updateAction && (
          <div className="px-1 pb-1" style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
            {updateAction}
          </div>
        )}
        <button
          onClick={onOpenSettings}
          aria-label="Settings"
          className="group flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-start outline-none transition-colors duration-150 hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-primary/40 dark:hover:bg-white/5"
        >
          <Settings
            size={16}
            className="shrink-0 text-foreground/65 transition-colors group-hover:text-foreground/90"
          />
          <span className="text-[13px] text-foreground/85 group-hover:text-foreground">
            Settings
          </span>
        </button>
      </div>
    </div>
  );
}
