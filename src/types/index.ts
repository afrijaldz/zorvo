/**
 * Core type definitions for Zorvo GUI
 */

import type { AgentOptions } from '../lib/acp-draft';
import type { Appearance } from '../lib/appearance';
import type { WorkerState } from '../lib/workers';

/** Mirrors the Rust `AgentProfile` (snake_case on the wire). */
export interface AgentProfile {
  id: string;
  name: string;
  command: string;
  detected: boolean;
  detected_path?: string | null;
  acp_program?: string | null;
  acp_args: string[];
  acp_program_path?: string | null;
  source: 'registry';
  version: string | null;
  distribution: 'npx' | 'uvx' | 'binary' | null;
  availability: AgentAvailability;
  /** What Install would do; null when the agent is ready. */
  install_plan: InstallStep[] | null;
  description: string | null;
  installed_on_system: boolean;
  listed: boolean;
}

export type AgentAvailability = 'ready' | 'needs_runtime' | 'not_installed';

/** One step of an agent's install plan, in the order the installer runs them. */
export interface InstallStep {
  kind: 'node' | 'uv' | 'agent' | 'prerequisite';
  /** "Node.js", "uv", the agent's name, or the prerequisite's command. */
  name: string;
  version: string;
  /** Known for runtimes only. */
  download_bytes: number | null;
}

export type CatalogStatus = 'by_zorvo' | 'on_your_mac' | 'ready' | 'not_installed' | 'unsupported' | 'waiting';

/** One registry agent as the catalog lists it, whether or not the user has it in use. */
export interface CatalogAgent {
  id: string;
  name: string;
  description: string | null;
  distribution: 'npx' | 'uvx' | 'binary';
  /** False once the registry dropped the agent. */
  listed: boolean;
  version: string | null;
  /** The newer version on offer, if any. */
  updateVersion: string | null;
  status: CatalogStatus;
  /** Where a program installed outside Zorvo lives. */
  location: string | null;
}

/** Why Zorvo cannot offer an agent the registry lists. */
export type UnavailableReason = 'no_checksum' | 'invalid_entry';

/** An agent the registry lists but Zorvo cannot offer; it cannot be added or installed. */
export interface UnavailableAgent {
  id: string;
  name: string;
  description: string | null;
  reason: UnavailableReason;
}

export interface AgentCatalog {
  /** Unix seconds of the last registry fetch; null if it never succeeded. */
  lastChecked: number | null;
  agents: CatalogAgent[];
  /** Registry agents Zorvo cannot offer, not in `agents`. */
  unavailable: UnavailableAgent[];
}

export type AgentTransport = 'acp';

export const TRANSPORT_ACP: AgentTransport = 'acp';

/** A permission mode id; `"ask"` is the safe default. */
export type PermissionMode = string;

export const DEFAULT_PERMISSION_MODE: PermissionMode = 'ask';

/** A project folder: `name` is shown in the UI, `path` is the absolute spawn cwd. */
export interface Workspace {
  name: string;
  path: string;
}

/** How much of an agent's context window is in use, in tokens. */
export interface ContextUsage {
  used: number;
  /** The window's size; 0 when the agent does not know it. */
  size: number;
  /** What the session has cost so far, when the agent reports it. */
  cost?: { amount: number; currency: string };
}

/** A git worktree a session runs in: its own checkout, on its own branch. */
export interface SessionWorktree {
  /** The workspace it was made from; the sidebar lists the session there. */
  repoPath: string;
  /** The worktree's root folder. */
  path: string;
  branch: string;
  /** The commit the worktree was made from; missing on worktrees saved before it was recorded. */
  startCommit?: string;
}

/** Which session's agent opened a session, and when. */
export interface OpenedByLink {
  sessionId: string;
  at: number;
  /** What the opener's agent calls this session (`session-3`); absent on a link saved before handles. */
  handle?: string;
}

export type WorkerTurnEnd = 'finished' | 'failed' | 'cancelled' | 'exited';

/** How a worker's task ended, with its own words and the files it reported changing. */
export interface WorkerOutcome {
  result: 'succeeded' | 'failed';
  at: number;
  summary?: string;
  files?: string[];
}

/** How a worker's last turn ended. */
export interface WorkerLastTurn {
  endedAt: number;
  how: WorkerTurnEnd;
  reason?: string;
}

/** A delegated task: the session that delegated it, the task, and when it ran. */
export interface DelegationLink {
  /** A, the session that delegated. */
  sessionId: string;
  /** The task as the user typed it. */
  task: string;
  startedAt: number;
  /** Set by End delegation; no report is sent after it. */
  endedAt?: number | null;
  /** What the opener's agent calls a worker (`worker-3`); absent on other links. */
  handle?: string;
  outcome?: WorkerOutcome | null;
  lastTurn?: WorkerLastTurn | null;
  /** When the worker's report reached the opener. */
  reportedAt?: number | null;
}

export interface Session {
  id: string;
  name: string;
  profileId: string;
  cwd: string;
  status: 'running' | 'idle' | 'waiting_approval' | 'terminated';
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  createdAt: number;
  endedAt?: number | null;
  exitCode?: number | null;
  forkedFrom?: string | null;
  agentSessionId?: string | null;
  /** Always `acp` now; old files may hold other values. */
  transport?: string;
  acpSessionId?: string | null;
  /** Set when the session runs in a worktree; `cwd` is then inside it. */
  worktree?: SessionWorktree | null;
  /** Shown in the sidebar's Pinned section. */
  pinned?: boolean;
  /** When the session was archived: hidden from the session list until unarchived. */
  archivedAt?: number | null;
  /** The user renamed the session, so the agent's own titles no longer replace its name. */
  namedByUser?: boolean;
  /** The agent finished while the user was looking at another session. */
  hasUnread?: boolean;
  /** The session was imported where the agent kept it, so its earlier messages are not shown here. */
  historyElsewhere?: boolean;
  /** The whole line Zorvo cut `name` from, shown on hover; set only when the name shortened it. */
  titleSource?: string;
  /** The compare run this session belongs to, when it was started from one. */
  compareRunId?: string | null;
  /** The session this one was delegated from; absent when the user started it themselves. */
  delegatedFrom?: DelegationLink | null;
  /** The session whose agent opened this one through Zorvo's tools; it reports to nobody. */
  openedBy?: OpenedByLink | null;
  /** Comments written on lines of the session's diff; absent when there are none. */
  reviewComments?: ReviewComment[];
  /** Comments written on the session's artifact pages; absent when there are none. */
  artifactComments?: ArtifactComment[];
  /** Set when the session runs privately; the model it was started with, whose key it spends, and its credit cap. */
  privateMode?: { modelId: string; ownKey?: boolean; sessionCap?: number };
  /** The last total this session used, kept across restarts; records themselves are in memory. */
  privateUsage?: { credits: number; estimated: boolean };
  /** Branches and pull requests the agent made itself, read from its shell commands; absent when none. */
  agentWork?: AgentWork;
}

/** What an agent made in a session that Zorvo did not: newest last, at most ten of each. */
export interface AgentWork {
  /** Branches it created, checked out new or pushed with `-u`. */
  branches: string[];
  /** Pull request addresses `gh pr create` printed. */
  pullRequestUrls: string[];
}

/** What a diff is compared with: the last commit, the base branch, or where the worktree started. */
export type ReviewTarget = 'head' | 'base' | 'start';

/** A comment on one line of a session's diff. A comment never moves: it is checked, not rebased. */
export interface ReviewComment {
  id: string;
  /** The path from the repository's root, as the diff lists it. */
  file: string;
  /** The path before a rename, for a comment on a removed line. */
  oldFile?: string;
  side: 'new' | 'old';
  /** Line number in that side's file, when the comment was written. */
  line: number;
  /** FNV-1a (32-bit, hex) of the row's raw text, so a long line needs no full copy. */
  lineHash: string;
  /** The line as written, cut to `MAX_QUOTE_LENGTH`. */
  quote: string;
  /** What the diff was compared with. A removed line's number depends on it. */
  target: ReviewTarget;
  body: string;
  createdAt: number;
  /** When a message holding this comment was sent. It says Send was pressed, not that the agent acted. */
  sentAt?: number;
}

export interface Settings {
  appearance: Appearance;
  defaultAgentId: string | null;
  onboardingCompleted: boolean;
  /** Agents the user switched on; undefined until they choose, when the defaults apply. */
  enabledAgents?: string[];
  /** Agents the user removed from the catalog. */
  removedAgents?: string[];
  /** The version last seen for each agent, by agent id. */
  agentVersions?: Record<string, string>;
  /** The update version already announced for each agent, by agent id. */
  notifiedUpdates?: Record<string, string>;
  /** Agents last seen signed in, by agent id: what lets the sidebar say Ready without asking again. */
  signedInAgents?: string[];
  /** Set once the live balance crossed below 50 and was handled; cleared when it reaches 50 again. */
  privateLowBalanceNotified?: boolean;
  /** Check private messages for secrets before sending; on unless the user turns it off. */
  secretGuard?: boolean;
  /** Which key private sessions spend: Zorvo credits or the user's own NEAR AI key. */
  paymentSource?: 'credits' | 'ownKey';
  /** Whether sessions are told about Zorvo's own tools. Off unless true; kept so a save does not drop it. */
  agentTools?: boolean;
  /** Whether agents may use apps on this Mac (computer use). Off unless `true`. */
  computerUse?: boolean;
  /** Whether the sessions Zorvo starts run with the agent's dynamic workflows on or off: Claude Code's Ultracode and Qwen Code's Workflow. Off unless `true`. */
  workflows?: boolean;
}

export interface RecentFolder {
  name: string;
  path: string;
  lastOpenedAt: number;
}

/** Everything the backend store keeps in `state.json` (camelCase on the wire). */
export interface PersistedState {
  version: number;
  settings: Settings;
  recentFolders: RecentFolder[];
  sessions: Session[];
  /** What each ACP agent offered last, by profile id; missing in files from older builds. */
  agentOptions?: Record<string, AgentOptions>;
}

export interface ActionCard {
  id: string;
  sessionId: string;
  title: string;
  prompt: string;
  commandSnippet?: string;
  toolName?: string;
  status: 'pending' | 'approved' | 'rejected';
  timestamp: number;
  /** ACP permission requests: the agent's own choices and the request to answer. */
  options?: PermissionChoice[];
  requestId?: string | number;
  /** A v2 permission stays answerable independently of foreground turns. */
  permissionProtocol?: 'v2';
  /** The requesting ACP child, distinct from the app session that routes the reply. */
  childSessionId?: string;
  /** The tool call the request is for, when the agent names it. */
  toolCallId?: string;
  /** The option the user picked, once answered. */
  chosenOptionId?: string;
  /** The mode changed after the agent asked; the card still needs its answer. */
  modeChanged?: boolean;
  /**
   * The files an edit would change, with its lines, from the request's diffs. A diff too large
   * to keep has no counts. Absent when the request carries none, and in transcripts saved
   * before it existed.
   */
  edits?: { path: string; added?: number; removed?: number }[];
  /**
   * Qwen Code's `ask_user_question`: the questions the agent asks, shown as a form.
   * Only the agent's own text; what the user types is never kept on the card.
   */
  questions?: UserQuestion[];
  /**
   * A card Zorvo made, not the agent: the agent called one of Zorvo's tools and the user
   * decides. It has no `requestId`; its answer goes to Zorvo's tool server.
   */
  zorvoTool?: ZorvoToolRequest;
  /**
   * A card Zorvo made for an agent's `request_access`: the apps the agent asks to use.
   * Its answer goes to `computer_use_answer`, never to the agent.
   */
  computerUse?: ComputerUseRequest;
}

/** How far an agent may go in an app: everything, look and click, look, or nothing. */
export type ComputerUseTier = 'full' | 'click' | 'view' | 'never';

/** One app on a computer-use card, as Zorvo read it from this Mac. */
export interface ComputerUseApp {
  /** What goes back for a ticked row; Rust gave it, and it names nothing outside its card. */
  key: string;
  name: string;
  path?: string;
  signer?: string;
  tier: ComputerUseTier;
  /** "Full use", "Click only", "View only", "Never allowed" or "Not on this Mac". */
  label: string;
  warning?: string;
  installed: boolean;
  /** A PNG data URL; dropped once the card is answered. */
  icon?: string;
}

export interface ComputerUseRequest {
  kind: 'apps';
  /** The agent's reason, already made safe to show. */
  reason: string;
  apps: ComputerUseApp[];
  /** The names of the apps the user allowed, once answered. */
  allowed?: string[];
}

/** What an agent asked Zorvo's tools for, as the approval card shows it. */
export interface ZorvoToolRequest {
  tool: 'delegate' | 'start_session' | 'browser';
  /** The agent that asked. */
  callerName: string;
  /** The agent the task is for. */
  targetName: string;
  targetId: string;
  /** Where the other agent would work: the caller's folder, or another one Zorvo knows. */
  folder: string;
  /** A new session in a folder that is not the caller's: asked every time, allowed once. */
  isOtherFolder?: true;
  /** A new session that gets a worktree of its own. */
  hasOwnWorktree?: true;
}

/** One question of Qwen Code's `ask_user_question`. */
export interface UserQuestion {
  question: string;
  /** A short label for the question. */
  header: string;
  options: UserQuestionOption[];
  multiSelect: boolean;
}

export interface UserQuestionOption {
  label: string;
  description?: string;
}

/** A command an agent offers, typed as `/name` in the prompt. */
export interface SlashCommand {
  name: string;
  description: string;
  /** What to type after the command, when it takes input. */
  hint?: string;
}

export interface PermissionChoice {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface ToolExecution {
  id: string;
  name: string;
  status: 'running' | 'paused' | 'completed' | 'failed';
  /** ACP tool kind, e.g. "read", "edit", "execute". */
  kind?: string;
  /** The tool's own name in its agent (e.g. Claude's "Task"), when the adapter reports one. */
  providerToolName?: string;
  /** When the agent announced the tool, in ms. */
  startedAt?: number;
  /** What the tool produced: diffs of files it changed and text output. */
  details?: ToolDetail[];
  /** Files it touched, as "path" or "path:line". */
  locations?: string[];
  /** The command it runs, when the agent gives one in its input. */
  command?: string;
  /** The tool call that started the subagent this tool belongs to, when the agent says so. */
  parentId?: string;
  /** On a subagent's own tool call: its type as the agent names it ("Explore"), when reported. */
  agentType?: string;
  /** On a subagent's own tool call: what the subagent did, in the order it arrived. */
  steps?: ChatMessagePart[];
  /** On a subagent's own tool call: the subagent's visible reasoning. */
  thinking?: string;
  /** The subagent wrote more text than is kept. */
  isTextCut?: boolean;
  /** ACP v2 tool call metadata, patched key by key by `tool_call_update`. */
  acpMeta?: Record<string, unknown>;
  /** ACP v2: the tool call currently advertises `capabilities.cancel`. Live only. */
  canCancel?: true;
}

/** An agent-owned ACP v2 display terminal, keyed by `terminalId`. */
export interface TerminalState {
  terminalId: string;
  command?: string;
  cwd?: string;
  size?: { cols: number; rows: number };
  /** The complete retained output bytes, RFC 4648 base64. */
  output?: string;
  /** Set when older output bytes were dropped to keep the transcript bounded. */
  truncated?: true;
  exitStatus?: { exitCode?: number; signal?: string };
  /** The terminal currently advertises `capabilities.cancel`. Live only. */
  canCancel?: true;
}

export type DiffRowKind = 'added' | 'removed' | 'context' | 'skipped';

export interface DiffRow {
  kind: DiffRowKind;
  /** The line, or for `skipped` how many unchanged lines were folded. */
  text: string;
}

export type ToolDetail =
  | { kind: 'text'; text: string }
  /**
   * The rows a diff shows (changed lines, 3 lines of context, folded runs), worked out once when the
   * agent sends it. ACP sends the whole file before and after every edit, so keeping those made a long
   * session's transcript tens of megabytes, and the page froze each time it was saved.
   */
  | {
      kind: 'diff';
      path: string;
      isNewFile: boolean;
      rows: DiffRow[];
      /** ACP v2: the operation from `changes` (add, delete, modify, move, copy), when reported. */
      operation?: string;
      /** ACP v2: where a move or copy came from. */
      oldPath?: string;
      /** ACP v2: the file kind from `changes`, such as text or binary. */
      fileType?: string;
    }
  /** A file change with no renderable patch: the path and its operation stay named. */
  | {
      kind: 'changed';
      path: string;
      isNewFile?: boolean;
      operation?: string;
      oldPath?: string;
      fileType?: string;
    };

/** One stretch of a reply, kept in the order the agent produced it. */
export type ChatMessagePart =
  | { kind: 'text'; text: string }
  /** Consecutive tool calls share one part. */
  | { kind: 'tools'; toolIds: string[] }
  /** An inline visual the agent showed; its markup is kept by the backend under `id`. */
  | { kind: 'visual'; id: string; title: string; visualKind: 'svg' | 'html' };

/** One step of an agent's plan, as reported over ACP. */
export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  priority?: string;
}

/** NEAR AI's signature check for one of a private reply's model calls. */
export type VerificationState = 'verified' | 'didnt_verify' | 'not_signed' | 'checking';
export type VerificationKind = 'provider_tee' | 'gateway' | 'unknown';

/** The folded signature state of a private reply; hashes and prompts are never kept here. */
export interface MessageVerification {
  state: VerificationState;
  kind?: VerificationKind;
  signer?: string;
  /** Calls NEAR AI signed, out of the calls this reply made. */
  signed: number;
  total: number;
  /** Tokens the reply's calls sent and got back, summed; absent when no call reported any. */
  promptTokens?: number;
  completionTokens?: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'agent';
  content: string;
  timestamp: number;
  /** False for a message replayed from the agent's history, which gives no per-message time. */
  hasKnownTime?: boolean;
  tools?: ToolExecution[];
  /** The reply's text and tool calls in the order the agent produced them; absent in older transcripts. */
  parts?: ChatMessagePart[];
  actionCard?: ActionCard;
  /** The agent's visible reasoning for this reply, when it streams any. */
  thinking?: string;
  plan?: PlanEntry[];
  /** v2's id for the plan shown on this reply, so a removal matches only its own plan. */
  planId?: string;
  /** Set when the agent's turn ended; the next reply starts a new message. */
  isComplete?: boolean;
  /** When the turn ended, for a reply whose time is known; `timestamp` is when the reply began. */
  completedAt?: number;
  /** Files the user sent with the message (ACP agents). */
  attachments?: string[];
  /** The agent's `messageId` for a user message replayed by `session/load`; its chunks share it. */
  replayId?: string;
  /** The agent's ACP v2 `messageId` for this message, keyed by role (user or agent). */
  acpMessageId?: string;
  /** The ACP v2 `messageId` of the agent thought shown in this reply's `thinking`. */
  acpThoughtId?: string;
  /** ACP v2 entity metadata, patched key by key by message upserts. */
  acpMeta?: Record<string, unknown>;
  /** ACP v2 thought metadata, patched key by key by thought upserts. */
  acpThoughtMeta?: Record<string, unknown>;
  /** A user prompt sent in ACP v2 whose agent message id has not been bound yet. */
  acpPending?: true;
  /** The visible content of this user message is Zorvo's sent prompt, not the agent echo. */
  acpOptimistic?: true;
  /** A report from a delegated session in A's transcript; the chat labels it From <agent>. */
  delegationReport?: { agentName: string; agentId?: string; handle?: string };
  /** One message that reports on several workers; the chat labels it Worker reports and lists them. */
  workerReport?: { workers: Array<{ agentName: string; agentId?: string; handle: string; state: WorkerState }> };
  /** On the user message that carries a task into a delegate: the agent of the session that gave it. */
  delegationTask?: { agentName: string; agentId?: string };
  /** On a session's first user message when it continued another agent's conversation: where it came from. */
  continuedFrom?: { sessionId: string; agentId: string; toAgentId?: string };
  /** A question the agent asked the user (ACP elicitation); never holds the answer. */
  elicitation?: ElicitationCard;
  /** The NEAR AI signature state of a private reply's model calls. */
  verification?: MessageVerification;
  /** Marks where the agent showed a page: Zorvo's own row, with the version shown then. */
  artifactCard?: ArtifactCard;
  /** The agent's `wrap_up` for this turn, and the user's answer from the box under it. */
  nextStep?: NextStep;
  /** Set on a turn's last reply when the turn ended with `end_turn`: only those get a next-step box. */
  endedNormally?: true;
  /** Set on a slash-command user message whose turn ended with `end_turn` and no agent output. */
  emptyCommandReply?: true;
  /** Where the agent compacted its context: Zorvo's own divider row, named by the agent's message id. */
  compaction?: {
    messageId: string;
    /** How the compaction ended; absent on a row saved before statuses were read. */
    status?: 'in_progress' | 'completed' | 'failed' | 'cancelled';
    /** The agent's summary of what it kept, when it sent one. */
    summary?: string;
    /** The agent's own words when the compaction failed. */
    error?: string;
  };
  /** A note Zorvo's own row says: an OpenCode goal, a Qwen goal, a hook that ended the turn. */
  note?: { key: string; text: string; tone?: 'quiet' | 'warning' };
  /** An ACP v2 display-only terminal the agent owns: its output and exit state, with no input. */
  terminal?: TerminalState;
  /** An ACP v2 session-directed message between sessions, not a user message or an agent reply. */
  sessionMessage?: {
    messageId: string;
    senderSessionId?: string;
    recipientSessionId?: string;
    senderMessageId?: string;
    recipientMessageId?: string;
  };
  /** Git tree snapshot captured right before this user message's turn, for optional file restore on rewind. */
  checkpoint?: string;
}

/** An action a next-step box can offer; the agent may pick one of them in `wrap_up`. */
export type NextStepAction = 'commit' | 'push' | 'create_pr' | 'merge' | 'auto_merge' | 'open_preview' | 'open_pr';

/** What an agent's `wrap_up` left on its reply, and what the user pressed in the box. */
export interface NextStep {
  recap?: string;
  ask?: string;
  pick?: NextStepAction;
  replies?: string[];
  answered?: { label: string; at: number };
}

/** One stored copy of an artifact's page. */
export interface ArtifactVersion {
  n: number;
  /** When it was shown, in ms. */
  at: number;
  bytes: number;
}

/** A page an agent made, with its versions (oldest first). The backend owns it. */
export interface Artifact {
  id: string;
  title: string;
  /** The agent's file, which is the artifact's identity within its session. */
  sourcePath: string;
  versions: ArtifactVersion[];
}

/** Where a comment is on an artifact page: selected text with its context, or a clicked element. */
/** Where on a page a comment is: text or an element, which the page can mark. */
export type PageAnchor =
  | { kind: 'text'; quote: string; before: string; after: string }
  | {
      kind: 'element';
      tag: string;
      elementId?: string;
      classes: string[];
      label?: string;
      text: string;
      path: string;
    };

/** A page anchor, or (on a canvas artboard only) the whole artboard, which has no mark. */
/** `system`: a design system comment on a whole token or component, which has no mark in a page. */
export type ArtifactAnchor = PageAnchor | { kind: 'artboard' } | { kind: 'system' };

/** What a design system comment is on: a token, a component, or a section of the brand book. */
export type DesignSystemTarget = { kind: 'token'; name: string } | { kind: 'component'; name: string } | { kind: 'section'; file: string };

/** Which part of a design system a comment is on, and the hash of what it was written on. */
export interface DesignSystemCommentRef {
  key: string;
  target: DesignSystemTarget;
  hash: string;
}

/** Which canvas artboard a comment is on, and the SHA-256 of its file when it was written. */
export interface CanvasCommentRef {
  key: string;
  artboardId: string;
  fileHash: string;
}

/** A comment on an artifact page, for the agent. It never moves to another version. */
export interface ArtifactComment {
  id: string;
  artifactId: string;
  /** The version it was written on. */
  version: number;
  anchor: ArtifactAnchor;
  body: string;
  createdAt: number;
  /** Send was pressed with it in the message, not that the agent acted. */
  sentAt?: number;
  /** Set on a canvas comment: `artifactId` is then the canvas key and `version` is 0. */
  canvas?: CanvasCommentRef;
  /** Set on a design system comment: `artifactId` is then the system key and `version` is 0. */
  designSystem?: DesignSystemCommentRef;
}

/** One version of one artifact, as the page view shows it. */
export interface PageRef {
  sessionId: string;
  artifactId: string;
  version: number;
}

/** A comment's number and where it is, for the page to draw. */
export interface PageMark {
  n: number;
  anchor: PageAnchor;
}

/** What an artifact page reported through Zorvo's script. */
export type PageMessage =
  | { kind: 'pick-text'; quote: string; before: string; after: string }
  | {
      kind: 'pick-element';
      tag: string;
      elementId?: string;
      classes: string[];
      label?: string;
      text: string;
      path: string;
    }
  | { kind: 'cancel' }
  | { kind: 'marks-missing'; numbers: number[] };

/** Where the agent showed a page (with the version shown then) or a canvas (with its artboard count then). */
export type ArtifactCard =
  | { kind?: undefined; artifactId: string; title: string; version: number }
  | { kind: 'canvas'; canvasKey: string; title: string; artboards: number }
  | { kind: 'motion'; motionKey: string; title: string; duration: number; formats: number }
  | { kind: 'video'; videoKey: string; title: string }
  | { kind: 'design-system'; designSystemKey: string; title: string; tokens: number; components: number };

export interface ElicitationChoice {
  value: string;
  title: string;
  description?: string;
}

export type ElicitationFieldKind =
  | { type: 'text'; format?: string; minLength?: number; maxLength?: number }
  | { type: 'number'; integer: boolean; minimum?: number; maximum?: number }
  | { type: 'boolean' }
  | { type: 'select'; options: ElicitationChoice[] }
  | { type: 'multiSelect'; options: ElicitationChoice[]; minItems?: number; maxItems?: number }
  | { type: 'unsupported'; rawType: string };

export interface ElicitationField {
  name: string;
  title?: string;
  description?: string;
  required: boolean;
  kind: ElicitationFieldKind;
  default?: unknown;
}

export type ElicitationStatus =
  | 'pending'
  | 'submitted'
  | 'declined'
  | 'dismissed'
  | 'opened'
  | 'completed'
  | 'unanswered';

/** What the user answered; sent to the agent and never stored in the transcript. */
export type ElicitationAnswer =
  | { action: 'accept'; content?: Record<string, unknown> }
  | { action: 'decline' }
  | { action: 'cancel' };

/** An agent's question in the transcript. Once answered it keeps no fields, url or typed values. */
export interface ElicitationCard {
  key: string;
  sessionId: string;
  /** The requesting ACP child, when the question came from a subagent. */
  childSessionId?: string;
  mode: 'form' | 'url';
  message: string;
  status: ElicitationStatus;
  timestamp: number;
  fields?: ElicitationField[];
  url?: string;
  host?: string;
  warnings?: ('punycode' | 'ip-address' | 'user-info')[];
  blocked?: string;
  /** Field errors from the last refused submit, by field name. */
  errors?: Record<string, string>;
}
