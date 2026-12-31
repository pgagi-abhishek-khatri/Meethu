// Types of the bridge that src/copilot/main/preload.js puts on `window.copilot`.
import type { CopilotEvent, Thread } from "./copilotState";

export interface CopilotSettings {
  enabled: boolean;
  autoOpen: boolean;
  panelSeconds: number; // the panel shrinks back to the dot after this many idle seconds (0 = never)
  mainModel: string;
  deepModel: string;
  summaryModel: string;
  queryModel?: string; // writes the project-file search queries
  userNames?: string; // names the others call you, for "asked of you"
  helpModel?: string;
  web: boolean;
  screenWatch: boolean;
  instructions: string;
  plan: string;
  startPrompt: string;
  endPrompt: string;
  endRecap: boolean;
  closingCard: boolean; // a card with lines to say when the call is ending
  closingPrompt: string;
  autoProject: boolean; // pick the project from the calendar event
  maxParallel: number;
  hotkey: string;
  hotkeyError?: string;
  retentionDays: number;
  behavior: string; // learned, global guide on how the copilot behaves (editable)
  ragEnabled: boolean; // index project files and search them in meetings
  mediaEmbedMinutes: number; // minutes of each audio/video file embedded as sound/picture
  hasKey: boolean; // the copilot can answer, on either provider
  hasOpenRouterKey?: boolean;
  // The user's own OpenAI-compatible server. Each job: "" = OpenRouter, "custom" (decideVia also "off").
  customUrl?: string;
  customModel?: string;
  customEmbedModel?: string;
  customFilesModel?: string;
  customDecideModel?: string;
  answerVia?: string;
  embedVia?: string;
  filesVia?: string;
  decideVia?: string;
  hasCustomKey?: boolean;
  customUrlError?: string;
  notSetUp?: string[];
  staleFiles?: number; // indexed with another embedding model
  keyFromEnv: boolean;
  hasAnthropicKey?: boolean; // optional BYOK for Claude models
  anthropicFromEnv?: boolean;
  anthropicKeyError?: string;
  anthropicKey?: string; // write-only: sent on save, never returned
  keyStorage?: "none" | "keychain" | "plaintext"; // plaintext: the OS keychain was unavailable
  keyWarning?: string; // a saved key that is not an OpenRouter key (ignored; the .env key is used)
  keyError?: string; // the key just pasted was refused
}

export type FileStatus =
  "queued" | "reading" | "analysing" | "indexing" | "embedding" | "ready" | "error";
export interface ProjectFile {
  id: number;
  path: string;
  name: string;
  kind: string | null; // text | office | pdf | image | audio | video
  status: FileStatus; // where indexing is; "ready" = the copilot can search it
  stage: string | null; // what it is doing now
  error: string | null;
  note: string | null; // e.g. only the first part was read
  summary: string | null; // what the file is, written when it was indexed
  bytes: number | null;
  chunks: number;
  cost: number; // dollars spent indexing it
}
// What adding files did: how many were taken and why the others were not.
export type AddFilesResult = { added: number; skipped: { name: string; reason: string }[] };

export type RuleKind = "title" | "domain" | "meet_url";
export interface ProjectRule {
  id: number;
  kind: RuleKind;
  pattern: string;
}
export interface Project {
  id: number;
  name: string;
  active: boolean;
  instructions: string; // how the copilot should talk in this project
  plan: string; // standing notes: goals, prices, who is who
  rules: ProjectRule[]; // calendar rules that pick this project for a meeting
  files: ProjectFile[];
}
// The project of the meeting on now, and the calendar event it is linked to.
export interface MeetingProject {
  projectId: number | null;
  name: string | null;
  event: { title: string; endsAt: number | null } | null;
}
export type CopilotScope = "auto" | "docs" | "meetings" | "code";
export interface MeetingLedgerItem {
  text: string;
  speaker?: string | null;
  at?: number | null;
}
// What one earlier meeting left behind (src/copilot/core/memory/meetingIntelligence.js).
export interface MeetingLedger {
  sessionId: string;
  title: string;
  startedAt: number;
  projectId: number | null;
  sameProject: boolean; // false: from another project (shown after this project's own meetings)
  summary: string;
  decisions: MeetingLedgerItem[];
  commitments: MeetingLedgerItem[];
  requirements: MeetingLedgerItem[];
  openIssues: MeetingLedgerItem[];
  topics: string[];
}
export interface IntelligenceResult {
  ok: boolean;
  error?: string;
  scope?: CopilotScope;
  text?: string;
  sources?: { kind: "docs" | "meetings" | "code"; name: string; where?: string | null }[];
}
export interface PastSession {
  id: string;
  started_at: number;
  ended_at: number | null;
  title: string | null;
  summary: string | null;
  project_id: number | null;
  cards: number;
}
export interface PastSessionDetail {
  session: PastSession;
  segments: {
    seq: number;
    source: string;
    speaker: string | null;
    text: string;
    at: number | null;
  }[];
  threads: Thread[];
  cards: {
    id: string;
    threadId: string;
    label: string | null;
    title: string | null;
    body: string | null;
    confidence: string | null;
    sources: { url: string; title?: string }[];
    status: string;
    feedback: string | null;
  }[];
}

export interface FileReferenceTarget {
  fileId?: number;
  projectId?: number;
  name: string;
  page?: number | null;
  where?: string | null;
  snippet?: string | null;
}

export interface ProjectFilePreview {
  ok: boolean;
  kind?: string;
  name?: string;
  mime?: string;
  text?: string;
  dataBase64?: string;
  truncated?: boolean;
  error?: string;
}

export interface LocalCodeRepoStats {
  filesScanned: number;
  codeModules: number;
  docsIndexed?: number;
  contractsCount?: number;
  mismatchesCount?: number;
  symbolsCount?: number;
  featuresCount?: number;
  indexedDocuments: number;
  indexMs: number;
  vectorCalls: number;
  embeddingTokens: number;
  truncated?: boolean; // the file cap was reached: part of the repo is not indexed
  skippedLarge?: number; // files over the size limit, left out
  secretsRedacted?: number; // credentials replaced in place before indexing
  secretsNotRead?: number; // secret files denied before opening
}

export interface LocalCodeRepo {
  id: number;
  projectId?: number | null;
  path: string;
  name: string;
  activeBranch: string | null;
  lastIndexedAt: number | null;
  stats: LocalCodeRepoStats | null;
}

export interface CodeHit {
  id: string;
  type: "module_md" | "ast_chunk" | "markdown_doc";
  relPath: string;
  heading: string;
  lineStart: number;
  score: number;
  matchedTerms: string[];
  text: string;
}

export interface CommitMatch {
  sha: string;
  fullSha: string;
  author: string;
  date: string;
  message: string;
  files: string[];
  score: number;
}

export interface LocalBranchInfo {
  name: string;
  sha: string;
  upstream: string | null;
  lastCommitSubject: string;
  isCurrent: boolean;
}

export interface LocalBranchDiffResult {
  ok: boolean;
  diff?: string;
  diffStat?: string;
  truncated?: boolean;
  stats?: { filesChanged: number; keptFiles: number; droppedFiles: string[] };
  error?: string;
}

export interface CodeModuleSummary {
  relPath: string;
  language: string;
  totalLines: number;
  classes: string[];
  functions: string[];
  markdown: string;
}

export interface SingleCodeContextResult {
  ok: boolean;
  fileName?: string;
  activeBranch?: string;
  summary?: string;
  markdown?: string;
  metrics?: {
    repoName: string;
    totalModules: number;
    includedModules: number;
    rawCodeChars: number;
    markdownChars: number;
    estRawTokens: number;
    estMarkdownTokens: number;
    compressionPct: number;
    vectorCalls: number;
    githubApiCalls: number;
  };
  error?: string;
}

export interface SummaryBundleResult {
  ok: boolean;
  repoName?: string;
  files?: Record<string, string>;
  manifest?: {
    schemaVersion: number;
    repoName: string;
    routerTokens?: number;
    routerHardCap?: number;
    counts: Record<string, number>;
    truncated: boolean;
    sections: Record<string, { chars: number; estTokens: number }>;
  };
  router?: string;
  routerTokens?: number;
  tokenizer?: { engine: string; isRealBpe: boolean };
  capExceeded?: boolean;
  layerA?: string;
  layerATokens?: number;
  error?: string;
}

export interface CodeAnalysisResult {
  ok: boolean;
  query?: string;
  route?: string;
  intent?: { route: string; tier: string; latencyMs: number; rationale: string };
  markdown?: string;
  evidence?: {
    gitFacts: { type: string; id: string; data: Record<string, unknown>; authority: number }[];
    branchComparison: LocalBranchDiffResult | null;
    commitMatches: CommitMatch[];
    codeHits: CodeHit[];
  };
  telemetry?: {
    totalMs: number;
    indexMs: number;
    searchMs: number;
    vectorCalls: number;
    embeddingTokens: number;
    githubApiCalls: number;
  };
  error?: string;
}

export interface CopilotBridge {
  onEvent(cb: (e: CopilotEvent) => void): () => void;
  startMeeting?(): Promise<void>;
  meetingError?(text: string, section?: string): Promise<void>;
  stopMeeting?(): Promise<void>;
  help(opts?: { focus?: string }): Promise<boolean>; // the Help button
  ask(q: {
    text: string;
    web?: boolean;
    threadId?: string;
    quote?: string;
    scope?: CopilotScope; // where to look: everywhere (auto), only the documents, past meetings, or the repo
    skippedId?: string; // a tapped item of the Skipped box: it leaves the box
    attachment?: {
      name: string;
      content: string;
      size?: number;
      type?: string;
    };
  }): Promise<string | false>;
  transcribeAudio?(
    audioData: ArrayBuffer,
    mimeType?: string
  ): Promise<{ ok: boolean; text?: string; error?: string }>;
  pause?(): Promise<boolean>;
  resume?(): Promise<boolean>;
  setSpeakerRole?(label: string, role: "client" | "team" | null): Promise<boolean>;
  togglePause?(): Promise<boolean>;
  cancel(id: string): Promise<void>;
  rerun(id: string): Promise<string | false>; // "Rerun with high effort": ask again on the deep model with its tools
  getIntelligence(): Promise<{ ledgers: MeetingLedger[] }>; // the last 10 meetings' decisions, commitments, requirements
  queryIntelligence(q: { query: string; scope?: CopilotScope }): Promise<IntelligenceResult>; // read-only, for the main chat
  createThread(title?: string): Promise<string>;
  renameThread(id: string, title: string): Promise<boolean>;
  closeThread(id: string): Promise<boolean>;
  feedback(
    sessionId: string | null,
    jobId: string,
    value: "up" | "down" | "dismissed" | null
  ): Promise<void>;
  suggestion?: {
    start(): Promise<{ ok: boolean; id?: number; error?: string }>;
    stop(): Promise<boolean>;
  };
  // PGAGI Workspace (read-only): sign-in state and the data the Connector page shows. Control panel only.
  pgagi?: {
    status(): Promise<PgagiStatus>;
    connect(): Promise<PgagiConnectResult>;
    cancelConnect(): Promise<{ status: "cancelled" | "idle" }>;
    disconnect(): Promise<{ status: "disconnected" }>;
    myWork(): Promise<PgagiRead<PgagiMyWork>>;
    projects(): Promise<PgagiRead<PgagiProject[]>>;
    onStatus(callback: (status: PgagiStatus) => void): () => void;
  };
  getSettings(): Promise<CopilotSettings>;
  updateSettings(
    patch: Partial<CopilotSettings> & { apiKey?: string; customKey?: string }
  ): Promise<CopilotSettings>;
  /** Tries each job set to the user's own server. */
  testConnection?(): Promise<{ job: string; ok: boolean; message: string }[]>;
  /** The notes screens' model calls; src/services/noteModel.ts is the only caller. */
  noteModel?: {
    start(request: {
      id: string;
      job: string;
      body: unknown;
    }): Promise<{ error?: string; status?: number; headers?: Record<string, string> }>;
    cancel(id: string): Promise<void>;
    onPart(
      callback: (part: {
        id: string;
        data?: Uint8Array<ArrayBuffer>;
        done?: true;
        error?: string;
      }) => void
    ): () => void;
  };
  projects: {
    list(): Promise<Project[]>;
    create(name: string): Promise<number>;
    rename(id: number, name: string): Promise<void>;
    update(
      id: number,
      patch: { name?: string; instructions?: string; plan?: string }
    ): Promise<void>;
    addRule(id: number, kind: RuleKind, pattern: string): Promise<number>;
    removeRule(id: number): Promise<void>;
    remove(id: number): Promise<void>;
    setActive(id: number, active: boolean): Promise<void>;
    addFiles(id: number): Promise<AddFilesResult>;
    addDropped?(id: number, files: FileList | File[]): Promise<AddFilesResult>; // control panel only
    removeFile(id: number): Promise<void>;
    downloadFile?(
      id: number
    ): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>;
    previewFile?(id: number): Promise<ProjectFilePreview>;
    reindex(id: number): Promise<boolean>;
  };
  sessionProject: {
    get(): Promise<MeetingProject>;
    // remember = teach the calendar rule; a pick made between meetings is kept over the calendar's match
    set(id: number | null, remember?: boolean): Promise<MeetingProject>;
  };
  screenShare?: {
    // control panel only: the one-time desktop permission to see the screen (Wayland)
    status(): Promise<{ supported: boolean; ready: boolean }>;
    setup(): Promise<{ ok: boolean; error?: string }>;
    forget(): Promise<boolean>;
  };
  sessions: {
    list(): Promise<PastSession[]>; // the newest 50
    count?(): Promise<number>; // control panel only: how many are saved in all
    get(id: string): Promise<PastSessionDetail | null>;
    byNote(noteId: number): Promise<PastSessionDetail | null>; // the copilot meeting recorded in a note
    remove(id: string): Promise<void>;
  };
  code?: {
    listRepos(projectId?: number | null): Promise<LocalCodeRepo[]>;
    pickRepo(
      projectId?: number | null
    ): Promise<{ ok: boolean; canceled?: boolean; repo?: LocalCodeRepo | null; error?: string }>;
    refreshRepo(
      repoDir: string,
      projectId?: number | null
    ): Promise<{ ok: boolean; repo?: LocalCodeRepo | null; error?: string }>;
    removeRepo(id: number, projectId?: number | null): Promise<boolean>;
    analyze(repoDir: string, query: string, topK?: number): Promise<CodeAnalysisResult>;
    branches(
      repoDir: string
    ): Promise<{ ok: boolean; current?: string; branches: LocalBranchInfo[] }>;
    diff(repoDir: string, base: string, head: string): Promise<LocalBranchDiffResult>;
    modules(
      repoDir: string
    ): Promise<{ ok: boolean; stats?: LocalCodeRepoStats; modules: CodeModuleSummary[] }>;
    getContextFile(repoDir: string): Promise<SingleCodeContextResult>;
    downloadContextFile(
      repoDir: string
    ): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>;
    getSummaryBundle?(repoDir: string): Promise<SummaryBundleResult>;
    exportSummaryBundle?(
      repoDir: string
    ): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>;
    readSlices?(
      repoDir: string,
      sliceRequests: { relPath: string; lineStart: number; lineEnd?: number }[]
    ): Promise<{
      ok: boolean;
      slices: { relPath: string; lineStart: number; lineEnd: number; text: string }[];
    }>;
    queryTool?(
      repoDir: string,
      toolName: "feature" | "find" | "symbol" | "endpoint" | "file" | "doc",
      ...args: unknown[]
    ): Promise<{ ok: boolean; result?: unknown; error?: string }>;
  };
  openWindow?(): Promise<void>; // control panel only: show the live window
  closeWindow?(): Promise<void>; // control panel only: hide the live window
  isWindowOpen?(): Promise<boolean>; // control panel only: whether the live window is visible
  onWindowState?(cb: (open: boolean) => void): () => void; // control panel only: live window visibility
  onSettingsUpdated?(cb: (settings: CopilotSettings) => void): () => void; // control panel only: settings sync
  openReference?(ref: FileReferenceTarget): Promise<{ ok: boolean; error?: string }>;
  onOpenReference?(cb: (ref: FileReferenceTarget) => void): () => void;
  openSettings?(section?: string): Promise<void>;
  window(
    action:
      "expand" | "mode" | "hide" | "close" | "open" | "drag-start" | "drag-move" | "drag-stop",
    value?: unknown // mode: "orb" | "full"; drag-start/drag-move: { x, y } screen point
  ): Promise<void>;
}

export interface PgagiStatus {
  connected: boolean;
  needsReconnect: boolean;
  connecting: boolean;
  name: string | null;
  email: string | null;
  role: string | null;
}
export type PgagiConnectResult =
  ({ status: "connected" } & PgagiStatus) | { status: "failed"; errorCode: string };
export type PgagiRead<T> = { ok: true; data: T } | { ok: false; errorCode: string };
export interface PgagiTicket {
  key: string;
  title: string;
  status: string;
  priority?: string;
  dueDate?: string | null;
  url?: string;
  project?: { key: string; name: string };
}
export interface PgagiMyWork {
  buckets: Record<"overdue" | "today" | "this_week" | "later", PgagiTicket[]>;
}
export interface PgagiProject {
  id: string;
  key: string;
  name: string;
  status: string;
  url?: string;
}

declare global {
  interface Window {
    copilot?: CopilotBridge;
  }
}
