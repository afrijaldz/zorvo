import type { ModelPrice } from "../lib/private-credits";
import type { RewindOptions } from "../hooks/useSessionRewind";
import type { NextStepView } from "./chat/NextStepBox";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown } from "lucide-react";
import { useArrivedKeys } from "../hooks/useArrivedKeys";
import { MessageRow } from "./chat/MessageRow";
import { BackgroundTasksLine, WorkingIndicator } from "./chat/ReplyExtras";
import { BackgroundAgentsNotice } from "./chat/BackgroundAgentsNotice";
import type { AgentTasks } from "../lib/agent-tasks";
import { visibleAgentTasks } from "../lib/session-overview";
import { AgentStallNotice } from "./chat/AgentStallNotice";
import { SelectionToolbar } from "./chat/SelectionToolbar";
import type { AgentFailures } from "../lib/agent-stall";
import { useLatest } from "../hooks/useLatest";
import { useReadAloud } from "../hooks/useReadAloud";
import { useStickToBottom } from "../hooks/useStickToBottom";
import { useChatSelection } from "../hooks/useChatSelection";
import { replyQuote } from "../lib/reply-quote";
import { isAwaitingUser } from "../lib/acp-elicitation";
import type { ArtifactCard, ChatMessage, ElicitationAnswer } from "../types";
import type { ContinuedFromView } from "./chat/ContinuedFromLine";
import type { SwitchTarget } from "../lib/agent-switch";

export type { ChatMessage, ToolExecution } from "../types";

/** Header label for agent messages when the host does not name the agent. */
const DEFAULT_AGENT_NAME = "Agent";

/** When the running turn began: the time of your newest message, unless it was replayed without one. */
function turnStartedAt(messages: readonly ChatMessage[]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user") return message.hasKnownTime === false ? undefined : message.timestamp;
  }
  return undefined;
}
const COPIED_FEEDBACK_MS = 2000;

/** An agent reply with no text, reasoning, plan, tools, card or visual is noise, not a message. */
function hasSomethingToShow(msg: ChatMessage): boolean {
  if (msg.role === "user") return true;
  return Boolean(
    msg.content.trim() || msg.thinking || msg.plan?.length || msg.tools?.length || msg.actionCard || msg.elicitation || msg.artifactCard ||
      msg.compaction || msg.note || msg.terminal || msg.sessionMessage || msg.parts?.some((part) => part.kind === "visual"),
  );
}

export interface ChatCanvasProps {
  messages: ChatMessage[];
  /** A message to bring into view; a new `nonce` jumps again. */
  jumpTo?: { messageId: string; nonce: number } | null;
  /** The jump was made: a later mount must not make it again. */
  onJumped?: () => void;
  /** Display name of the agent behind this conversation, e.g. "Claude Code". */
  agentName?: string;
  /** The session on screen, so a reply can read its inline visuals. Absent in a popout. */
  visualSessionId?: string;
  /** The session whose transcript holds these messages, so an attachment can be opened. */
  sessionId?: string;
  /** The agent's id, for its logo over each reply. */
  agentProfileId?: string;
  /** No agent id: fork with the session's own agent. */
  onForkBranch?: (messageId: string, agentId?: string) => void;
  /** The agents the Fork menu offers, the session's own first. */
  forkAgents?: readonly SwitchTarget[];
  /** Names the agent and source of a message that continued another agent's conversation. */
  continuedFromOf?: (mark: NonNullable<ChatMessage["continuedFrom"]>) => ContinuedFromView;
  /** Answers an ACP permission card with one of the agent's options; `answers` are a question card's typed answers. */
  onChooseOption?: (cardId: string, optionId: string, answers?: Record<string, string>) => void;
  /** Answers an agent's request for input or to open a page. */
  onAnswerElicitation?: (key: string, answer: ElicitationAnswer) => void;
  /** Opens an agent's page again after the user opened it once. */
  onReopenElicitationUrl?: (key: string) => void;
  /** The ids of the session's artifacts, so a card of a deleted one reads Removed. */
  artifactIds?: ReadonlySet<string>;
  /** Shows an artifact card's version in the Artifacts tab; absent in a popout. */
  onOpenArtifact?: (card: ArtifactCard) => void;
  /** Opens NEAR AI's Verification Center from a private reply's badge. */
  onOpenUrl?: (url: string) => void;
  /** The private model id, for a reply's verification popover. */
  privateModelId?: string;
  /** That model's listed price, for a reply's credits. */
  privateModel?: ModelPrice | null;
  /** True while the agent works on its turn: shown under the last message. */
  isWorking?: boolean;
  /** True while the agent process is still starting: shows "Starting <Agent>…" and suppresses quiet silence notices. */
  isStarting?: boolean;
  /** Live background tasks (shells / subagents) running while the turn is idle. */
  backgroundTaskCount?: number;
  /** Opens the live background tasks view (Inspector Tasks tab or Overview card). */
  onOpenBackgroundTasks?: () => void;
  /** The active next-step box; null when none is active; left out in a popout, which shows the words only. */
  nextStep?: NextStepView | null;
  /** Failed requests in a row the agent reported while it works. */
  failures?: AgentFailures;
  /** Qwen Code's background agents, for the notice that says they have gone quiet; never while a turn runs. */
  agentTasks?: AgentTasks | null;
  /** Stops the turn; offered in the notice shown when the agent seems stuck. */
  onStop?: () => void;
  /** When the user pressed Stop in this turn, until it ends. */
  stopAskedAt?: number;
  /** Ends the agent's process, offered when it has not acted on Stop. */
  onEndAgent?: () => void;
  /** Which conversation is shown; switching starts at its newest output. */
  conversationId?: string;
  /** Starts again from before one of your messages; Rewind is offered only when given. */
  onRewind?: (messageId: string, options?: RewindOptions) => void;
  /** Shown above the conversation, e.g. the folder and branch the session works in. */
  header?: ReactNode;
  /** B's quiet line above its first message: who delegated this session. */
  delegatedFrom?: ReactNode;
  /** A delegation's status under the messages, before the turn's own status. */
  delegationStatus?: ReactNode;
  /** The line that says which apps the session's agent may use, always mounted for a session. */
  computerUseStatus?: ReactNode;
  /** A window with no overview card (a popout) shows a subagent's steps under the reply's tools. */
  showSubagentSteps?: boolean;
  /** Shown under the last message and the turn's status (a failed turn's card). */
  footer?: ReactNode;
  /** Puts a quote of text selected in a message into the message box; Reply is offered only when given. */
  onReply?: (quote: string) => void;
  /** Why the message box cannot take a quote now: Reply shows it and does nothing. */
  replyBlockedReason?: string;
}

/** The key of a message's permission or input card, which can arrive after the message itself. */
function cardKeyOf(message: ChatMessage): string | undefined {
  if (message.actionCard) return `card:${message.actionCard.id}`;
  if (message.elicitation) return `elicitation:${message.elicitation.key}`;
  return undefined;
}

function appearKeysOf(message: ChatMessage): string[] {
  const card = cardKeyOf(message);
  return card ? [message.id, card] : [message.id];
}

export function ChatCanvas({
  messages,
  jumpTo,
  onJumped,
  agentName = DEFAULT_AGENT_NAME,
  visualSessionId,
  sessionId,
  agentProfileId,
  onForkBranch,
  forkAgents,
  continuedFromOf,
  onChooseOption,
  onAnswerElicitation,
  onReopenElicitationUrl,
  artifactIds,
  onOpenArtifact,
  onOpenUrl,
  privateModelId,
  privateModel,
  isWorking = false,
  isStarting = false,
  backgroundTaskCount = 0,
  onOpenBackgroundTasks,
  nextStep,
  failures,
  agentTasks,
  onStop,
  stopAskedAt,
  onEndAgent,
  conversationId,
  onRewind,
  header,
  delegatedFrom,
  delegationStatus,
  computerUseStatus,
  showSubagentSteps = false,
  footer,
  onReply,
  replyBlockedReason,
}: ChatCanvasProps) {
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const readAloud = useReadAloud();
  const visibleMessages = useMemo(() => messages.filter(hasSomethingToShow), [messages]);
  // What arrived while this chat is on screen fades in once: a message, and a card that came after its message.
  const appearKeys = useMemo(() => visibleMessages.flatMap(appearKeysOf), [visibleMessages]);
  const arrived = useArrivedKeys(conversationId, appearKeys);
  const lastMessage = visibleMessages[visibleMessages.length - 1];
  // While a turn runs, its replies (one or more, after the last user message)
  // are still being written: copying or forking them makes no sense yet.
  let lastUserIndex = -1;
  let lastAgentIndex = -1;
  for (let i = visibleMessages.length - 1; i >= 0; i -= 1) {
    if (lastUserIndex === -1 && visibleMessages[i].role === "user") lastUserIndex = i;
    if (lastAgentIndex === -1 && visibleMessages[i].role === "agent") lastAgentIndex = i;
    if (lastUserIndex !== -1 && lastAgentIndex !== -1) break;
  }
  // The turn the user is watching is the newest reply (or replies) after their
  // last message. A transcript with no user message has only its newest reply.
  const currentTurnStartsAt = lastUserIndex >= 0 ? lastUserIndex + 1 : Math.max(lastAgentIndex, 0);
  // The turn stays open while the agent works or waits on the user; the
  // working indicator hides in the latter case, but its replies are unfinished.
  // An unsolicited background reply can open after an earlier completed reply with no user message
  // in between: start the open turn at the first unfinished reply so completed ones keep their actions.
  const isTurnOpen = isWorking || isAwaitingUser(messages);
  let runningTurnStartsAt = visibleMessages.length;
  if (isTurnOpen) {
    const firstOpen = visibleMessages.findIndex((msg, index) => index > lastUserIndex && msg.role === "agent" && !msg.isComplete);
    runningTurnStartsAt = firstOpen >= 0 ? firstOpen : visibleMessages.length;
  }

  // Follow new output to the bottom while the user is there; once they scroll
  // up to read, leave the view alone.
  const stickToBottom = useStickToBottom();
  const { stopFollowing } = stickToBottom;
  const onJumpedRef = useLatest(onJumped);
  useEffect(() => {
    const target = jumpTo ? document.getElementById(`message-${jumpTo.messageId}`) : null;
    if (!target) return;
    stopFollowing();
    target.scrollIntoView({ block: "center" });
    // A press does not count as keyboard focus, so the mark is its own, and it leaves with the focus.
    target.dataset.jumped = "true";
    target.addEventListener("blur", () => delete target.dataset.jumped, { once: true });
    target.focus({ preventScroll: true });
    onJumpedRef.current?.();
  }, [jumpTo, stopFollowing, onJumpedRef]);
  // A message the user just sent, or another conversation opened, always
  // brings the view down to the newest output. The view itself stays mounted,
  // so switching conversations does not stop Read aloud.
  const lastIdRef = useRef(lastMessage?.id);
  const conversationRef = useRef(conversationId);
  useLayoutEffect(() => {
    const isNewUserMessage = lastMessage?.role === "user" && lastMessage.id !== lastIdRef.current;
    const isOtherConversation = conversationId !== conversationRef.current;
    lastIdRef.current = lastMessage?.id;
    conversationRef.current = conversationId;
    if (isNewUserMessage || isOtherConversation) stickToBottom.scrollToBottom();
    else stickToBottom.followNewContent();
    // lastMessage derives from messages, so messages is the dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, isWorking, conversationId, stickToBottom.scrollToBottom, stickToBottom.followNewContent]);

  const onForkRef = useLatest(onForkBranch);
  const continuedFromRef = useLatest(continuedFromOf);
  const onRewindRef = useLatest(onRewind);
  const onChooseOptionRef = useLatest(onChooseOption);
  const onAnswerElicitationRef = useLatest(onAnswerElicitation);
  const onReopenElicitationUrlRef = useLatest(onReopenElicitationUrl);
  const onOpenArtifactRef = useLatest(onOpenArtifact);
  const onOpenUrlRef = useLatest(onOpenUrl);
  const handleOpenArtifact = useCallback((card: ArtifactCard) => onOpenArtifactRef.current?.(card), [onOpenArtifactRef]);
  const handleOpenUrl = useCallback((url: string) => onOpenUrlRef.current?.(url), [onOpenUrlRef]);

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
  }, []);
  const handleCopyMessage = useCallback((id: string, content: string) => {
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(content);
      setCopiedMessageId(id);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedMessageId(null);
      }, COPIED_FEEDBACK_MS);
    }
  }, []);
  // These take the message id, so every row gets the same function and an
  // unchanged row is not re-rendered when the host makes a new closure.
  const handleFork = useCallback(
    (id: string, agentId?: string) => (agentId === undefined ? onForkRef.current?.(id) : onForkRef.current?.(id, agentId)),
    [onForkRef],
  );
  const handleContinuedFrom = useCallback(
    (mark: NonNullable<ChatMessage["continuedFrom"]>) =>
      continuedFromRef.current?.(mark) ?? { agentName, sourceName: null },
    [continuedFromRef, agentName],
  );
  const handleRewind = useCallback(
    (id: string, options?: RewindOptions) => (options ? onRewindRef.current?.(id, options) : onRewindRef.current?.(id)),
    [onRewindRef],
  );
  const handleChooseOption = useCallback(
    (cardId: string, optionId: string, answers?: Record<string, string>) =>
      answers ? onChooseOptionRef.current?.(cardId, optionId, answers) : onChooseOptionRef.current?.(cardId, optionId),
    [onChooseOptionRef],
  );
  const handleAnswerElicitation = useCallback(
    (key: string, answer: ElicitationAnswer) => onAnswerElicitationRef.current?.(key, answer),
    [onAnswerElicitationRef],
  );
  const handleReopenElicitationUrl = useCallback(
    (key: string) => onReopenElicitationUrlRef.current?.(key),
    [onReopenElicitationUrlRef],
  );
  const chatSelection = useChatSelection(onReply !== undefined);
  const replyToSelection = () => {
    const quote = chatSelection.selected ? replyQuote(chatSelection.selected.text, chatSelection.selected.isCode) : "";
    chatSelection.clear();
    if (quote && !replyBlockedReason) onReply?.(quote);
  };

  const { toggle: toggleReadAloud } = readAloud;
  const handleToggleReadAloud = useCallback(
    (id: string, content: string) => toggleReadAloud(id, content),
    [toggleReadAloud],
  );

  // The working line and the stall notice name the agent; a conversation with no known agent says "The agent".
  const shownAgentName = agentName === DEFAULT_AGENT_NAME ? "The agent" : agentName;
  // When the agent started working while this conversation was on screen. Try again sends a
  // failed prompt in place, with no new message, so your message's time alone would be minutes off.
  const [workingSince, setWorkingSince] = useState<number | null>(null);
  const [seenWork, setSeenWork] = useState({ isWorking, conversationId });
  if (seenWork.isWorking !== isWorking || seenWork.conversationId !== conversationId) {
    setSeenWork({ isWorking, conversationId });
    setWorkingSince(isWorking && seenWork.conversationId === conversationId ? Date.now() : null);
  }
  const sentAt = turnStartedAt(visibleMessages);
  const workStartedAt = workingSince !== null && sentAt !== undefined ? Math.max(sentAt, workingSince) : (workingSince ?? sentAt);

  return (
    // The frame the jump button floats in, so it stays put while the chat under it scrolls.
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={stickToBottom.containerRef}
        onScroll={(event) => {
          stickToBottom.onScroll();
          chatSelection.onScroll(event.currentTarget);
        }}
        onMouseUp={(event) => chatSelection.onMouseUp(event.currentTarget)}
        onWheel={stickToBottom.onWheel}
        onKeyDown={stickToBottom.onKeyDown}
        onTouchStart={stickToBottom.onTouchStart}
        onTouchMove={stickToBottom.onTouchMove}
        data-testid="chat-canvas-container"
        // Relative, so what is absolutely placed inside the chat (its sr-only live lines) scrolls and clips
        // with it; placed by the frame around it, it would stretch the main column into a second scroll.
        className="relative flex-1 overflow-y-auto overflow-x-hidden overscroll-contain pt-9 px-8 pb-4"
      >
        {/* The content alone, so its growth can be watched apart from the frame's own size. */}
        <div ref={stickToBottom.contentRef} className="space-y-8">
          {header && <div className="mx-auto w-full max-w-chat">{header}</div>}
          {delegatedFrom && <div className="mx-auto w-full max-w-chat">{delegatedFrom}</div>}
          {visibleMessages.map((msg, index) => (
            <MessageRow
              key={msg.id}
              message={msg}
              agentName={agentName}
              agentProfileId={agentProfileId}
              visualSessionId={visualSessionId}
              sessionId={sessionId}
              isLast={msg === lastMessage}
              // Only the row the box belongs to gets the view, so the others keep their memo.
              nextStep={nextStep === undefined ? undefined : nextStep?.messageId === msg.id ? nextStep : null}
              isCurrentTurn={msg.role === "agent" && index >= currentTurnStartsAt}
              showActions={msg.role !== "user" && index < runningTurnStartsAt}
              copied={copiedMessageId === msg.id}
              speaking={readAloud.speakingMessageId === msg.id}
              readAloudSupported={readAloud.supported}
              onCopy={handleCopyMessage}
              onFork={onForkBranch ? handleFork : undefined}
              forkAgents={forkAgents}
              continuedFromOf={continuedFromOf ? handleContinuedFrom : undefined}
              onRewind={onRewind ? handleRewind : undefined}
              onToggleReadAloud={handleToggleReadAloud}
              onChooseOption={onChooseOption ? handleChooseOption : undefined}
              onAnswerElicitation={onAnswerElicitation ? handleAnswerElicitation : undefined}
              onReopenElicitationUrl={onReopenElicitationUrl ? handleReopenElicitationUrl : undefined}
              artifactIds={artifactIds}
              onOpenArtifact={onOpenArtifact ? handleOpenArtifact : undefined}
              onOpenUrl={onOpenUrl ? handleOpenUrl : undefined}
              privateModelId={privateModelId}
              privateModel={privateModel}
              showSubagentSteps={showSubagentSteps}
              appears={arrived.has(msg.id)}
              cardAppears={!arrived.has(msg.id) && arrived.has(cardKeyOf(msg) ?? "")}
              deferLayout={index < visibleMessages.length - 12 && jumpTo?.messageId !== msg.id}
            />
          ))}
          {delegationStatus}
          {computerUseStatus}
          {isWorking && <WorkingIndicator agentName={shownAgentName} since={workStartedAt} isStarting={isStarting} />}
          {isWorking && (
            <AgentStallNotice
              agentName={shownAgentName}
              messages={messages}
              failures={failures}
              onStop={onStop}
              stopAskedAt={stopAskedAt}
              onEndAgent={onEndAgent}
              isStarting={isStarting}
            />
          )}
          {!isTurnOpen && backgroundTaskCount > 0 && (
            <BackgroundTasksLine count={backgroundTaskCount} onView={onOpenBackgroundTasks} />
          )}
          {!isTurnOpen && agentTasks && (
            <BackgroundAgentsNotice
              agentName={agentName === DEFAULT_AGENT_NAME ? undefined : agentName}
              tasks={visibleAgentTasks(agentTasks.tasks, messages)}
              asOf={agentTasks.asOf}
            />
          )}
          {footer && <div className="mx-auto w-full max-w-chat">{footer}</div>}
          {chatSelection.selected && (
            <SelectionToolbar selection={chatSelection.selected} blockedReason={replyBlockedReason} onReply={replyToSelection} />
          )}
        </div>
      </div>
      {stickToBottom.isAwayFromBottom && (
        <button
          type="button"
          aria-label="Jump to the newest message"
          title="Jump to the newest message"
          onClick={stickToBottom.scrollToBottom}
          // Round and raised, since it floats over the messages; none of IconButton's sizes is one to aim at over text.
          className={`focus-ring absolute bottom-4 left-1/2 z-10 flex h-9 -translate-x-1/2 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-border bg-surface-2 text-caption font-medium text-fg-secondary shadow-popover transition-[color,background-color,transform] hover:bg-surface-hover hover:text-fg active:bg-surface-3 motion-safe:active:scale-[0.97] motion-safe:animate-menu-in ${
            isTurnOpen ? "px-3.5" : "w-9"
          }`}
        >
          <ArrowDown size={15} aria-hidden="true" />
          {isTurnOpen && <span>New reply</span>}
        </button>
      )}
    </div>
  );
}
