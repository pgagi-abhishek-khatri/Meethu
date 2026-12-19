import type React from "react";
import { Home, Video, Folder, Calendar } from "./icons";

// Internal ids are kept stable ("personal-notes" is the Meetings page) because
// meeting navigation, notifications and the recording pill key off them.
export type ControlPanelView = "home" | "personal-notes" | "projects" | "integrations";

export interface ControlPanelNavItem {
  id: ControlPanelView;
  label: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
}

const NAV_ITEMS: ControlPanelNavItem[] = [
  { id: "home", label: "Home", icon: Home },
  { id: "personal-notes", label: "Meetings", icon: Video },
  { id: "projects", label: "Projects", icon: Folder },
  { id: "integrations", label: "Calendar", icon: Calendar },
];

/**
 * Single source of truth for main-window navigation. The sidebar renders these
 * rows and the top bar shows the active item's label as the page title.
 */
export function useControlPanelNavItems(): ControlPanelNavItem[] {
  return NAV_ITEMS;
}
