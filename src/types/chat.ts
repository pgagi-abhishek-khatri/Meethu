export interface ContainerScope {
  spaceId: number;
  folderId: number | null;
}

export interface ConversationListItem {
  id: number;
  title: string;
  created_at: string;
  updated_at: string;
  message_count: number;
}
