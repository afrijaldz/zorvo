/**
 * Builds the Markdown handoff document used to fork a conversation into a new
 * agent session, plus the one-line prompt that points the new agent at it.
 *
 * The prompt stays on one line: it becomes the new session's first message,
 * and a line break in the handoff path must not split it into extra text.
 */
import type { ChatMessage } from "../types";

/** Upper bound for the handoff document, in UTF-16 code units. */
export const MAX_HANDOFF_CHARS = 60000;

const SECTION_SEPARATOR = "\n\n";
const LINE_BREAK_PATTERN = /[\r\n]+/g;

export interface ForkHandoffMeta {
  sourceSessionName: string;
  agentName: string;
  cwd: string;
  createdAt: number;
  /** The document's heading; a delegation says it is one instead of a fork. */
  title?: string;
  /** A line under the heading, before the fields. */
  note?: string;
  /** Where the new session's copy of each visual's markup is, by visual id. */
  visualPaths?: Readonly<Record<string, string>>;
}

const DEFAULT_HANDOFF_TITLE = "# Session handoff";

function buildHeader(meta: ForkHandoffMeta): string {
  return [
    meta.title ?? DEFAULT_HANDOFF_TITLE,
    ...(meta.note ? [meta.note] : []),
    "",
    `- Source session: ${meta.sourceSessionName}`,
    `- Agent: ${meta.agentName}`,
    `- Folder: ${meta.cwd}`,
    `- Created: ${new Date(meta.createdAt).toISOString()}`,
    "",
    "> Note: files on disk may have changed since this point in the conversation.",
  ].join("\n");
}

type VisualPart = Extract<NonNullable<ChatMessage["parts"]>[number], { kind: "visual" }>;

/** A visual is in Zorvo's own store, so the new agent is told it was shown, and where a copy is. */
function visualLine(part: VisualPart, paths: ForkHandoffMeta["visualPaths"]): string {
  const path = paths?.[part.id];
  const where =
    path === undefined
      ? "its markup is not in this file"
      : `a copy of its markup is in "${path.replace(LINE_BREAK_PATTERN, " ")}"`;
  return `- Visual shown: "${part.title.replace(LINE_BREAK_PATTERN, " ")}" (${part.visualKind.toUpperCase()}, ${where})`;
}

function buildActivityLines(message: ChatMessage, visualPaths: ForkHandoffMeta["visualPaths"]): string[] {
  const tools = message.tools ?? [];
  const byId = new Map(tools.map((tool) => [tool.id, tool]));
  // A subagent's work is listed under its own tool call: its tools, and what it said, which is
  // kept on the tool and not in the reply's text.
  const toolLines = tools
    .filter((tool) => tool.parentId === undefined)
    .flatMap((tool) => [
      `- Tool: ${tool.name}`,
      ...(tool.steps ?? []).flatMap((step) =>
        step.kind === "text"
          ? step.text.split("\n").map((line) => `  > ${line}`)
          : step.kind === "tools"
            ? step.toolIds.flatMap((id) => (byId.has(id) ? [`  - Tool: ${byId.get(id)?.name}`] : []))
            : [],
      ),
    ]);
  const card = message.actionCard;
  const cardLines = card
    ? [`- Approval requested: ${card.prompt} (${card.status})`]
    : [];
  // The files themselves are not copied: their paths let the new agent read them again.
  const attachmentLines = (message.attachments ?? []).map((path) => `- Attached: ${path}`);
  const visualLines = (message.parts ?? []).flatMap((part) =>
    part.kind === "visual" ? [visualLine(part, visualPaths)] : [],
  );
  return [...attachmentLines, ...toolLines, ...visualLines, ...cardLines];
}

function buildSection(message: ChatMessage, visualPaths: ForkHandoffMeta["visualPaths"]): string {
  const heading = message.role === "user" ? "### User" : "### Agent";
  const activity = buildActivityLines(message, visualPaths);
  const parts = [heading, activity.join("\n"), message.content].filter(
    (part) => part.length > 0,
  );
  return parts.join(SECTION_SEPARATOR);
}

function omittedNote(count: number): string {
  return `_${count} earlier messages omitted._`;
}

/** Number of oldest sections to drop so header, note and the rest fit the cap. */
function countSectionsToDrop(header: string, sections: readonly string[]): number {
  const separatorLength = SECTION_SEPARATOR.length;
  let remaining = sections.reduce(
    (total, section) => total + separatorLength + section.length,
    header.length,
  );
  if (remaining <= MAX_HANDOFF_CHARS) return 0;

  let dropped = 0;
  while (dropped < sections.length - 1) {
    remaining -= separatorLength + sections[dropped].length;
    dropped += 1;
    const noteLength = separatorLength + omittedNote(dropped).length;
    if (remaining + noteLength <= MAX_HANDOFF_CHARS) break;
  }
  return dropped;
}

/**
 * Renders the conversation up to and including `uptoMessageId` as Markdown,
 * dropping the oldest messages first when it would exceed `MAX_HANDOFF_CHARS`.
 */
export function buildForkHandoff(
  messages: readonly ChatMessage[],
  uptoMessageId: string,
  meta: ForkHandoffMeta,
): string {
  const uptoIndex = messages.findIndex((message) => message.id === uptoMessageId);
  if (uptoIndex === -1) {
    throw new Error(`Cannot fork: message "${uptoMessageId}" was not found`);
  }

  const header = buildHeader(meta);
  // A compaction divider, note, terminal or inter-session message has no reply words of its own.
  const sections = messages
    .slice(0, uptoIndex + 1)
    .flatMap((message) =>
      message.compaction || message.note || message.terminal || message.sessionMessage
        ? []
        : [buildSection(message, meta.visualPaths)],
    );
  const dropped = countSectionsToDrop(header, sections);
  const note = dropped > 0 ? [omittedNote(dropped)] : [];
  const document = [header, ...note, ...sections.slice(dropped)].join(
    SECTION_SEPARATOR,
  );
  return document.slice(0, MAX_HANDOFF_CHARS);
}

/**
 * The fork's first visible message. The read-this-file instruction goes to the
 * agent as hidden context instead, so the chat does not show an app data path.
 * A fork exists to take the conversation somewhere new, so this stays neutral:
 * the hidden context is what tells the agent to wait.
 */
export const FORK_FIRST_MESSAGE = "Pick up from the previous session.";

/**
 * Hidden context for the forked session: the conversation so far is in the
 * handoff file. It is sent ahead of `FORK_FIRST_MESSAGE` and never shown.
 * One line, because it goes out with the prompt as one block. The path is
 * quoted because app data dirs often contain spaces
 * (e.g. "~/Library/Application Support/...").
 *
 * The agent must load the context and stop: a fork is the user's opening move,
 * so resuming the previous task on its own would act without being asked.
 */
export function buildForkPrompt(handoffPath: string): string {
  const safePath = handoffPath.replace(LINE_BREAK_PATTERN, " ");
  return (
    `Read the file "${safePath}" for the context of a previous session. ` +
    "Do not mention the file. Do not continue any task or make changes yet: " +
    "reply briefly that you are ready and wait for my next message."
  );
}

/**
 * What a rewound session's fresh agent is told ahead of the user's message:
 * the conversation so far is in the handoff, and the message follows.
 */
export function buildRewindContext(handoffPath: string): string {
  const safePath = handoffPath.replace(LINE_BREAK_PATTERN, " ");
  return (
    `Read the file "${safePath}" for this conversation so far, then answer my message below. ` +
    "Do not mention the file."
  );
}
