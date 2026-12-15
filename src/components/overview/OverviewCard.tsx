import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  ExternalLink,
  FileDiff,
  FileText,
  Folder,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Image as ImageIcon,
  LoaderCircle,
  PanelsTopLeft,
  Terminal,
  Users,
  Wrench,
  X,
} from "lucide-react";
import type { PullRequestStatus } from "../../hooks/usePullRequest";
import { useNow } from "../../hooks/useNow";
import type { TaskTab } from "../../hooks/useTaskTabs";
import { fileNameOf } from "../../lib/attachments";
import { formatElapsed } from "../../lib/background-tasks";
import { fileNameAndFolder, pathInFolder, type CreatedFile } from "../../lib/created-files";
import { escapeVisible } from "../../lib/visible-text";
import {
  LOOK_STYLE,
  pullRequestChecksSummary,
  pullRequestLine,
  pullRequestLook,
  pullRequestStateWord,
  type PullRequestChecksTone,
  type PullRequestLook,
} from "../../lib/pull-request-look";
import { formatRelativeTime } from "../../lib/relative-time";
import { newestVersion } from "../../lib/artifacts";
import { SECTION_CAP, type Overview, type OverviewTask } from "../../lib/session-overview";
import { ImagePreviewDialog } from "../composer/ImagePreviewDialog";
import { AttachmentViewDialog } from "../composer/AttachmentViewDialog";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";

export interface OverviewCardProps {
  overview: Overview;
  /** The session the card belongs to: its transcript decides which attachments the viewer may read. */
  sessionId: string;
  agentName: string;
  /** Lines added and removed against HEAD; null outside a repository, undefined while they are read. */
  changes: ChangeCountsOf | null | undefined;
  folderName?: string;
  branch?: string;
  /** The folder the file viewer shows: a file must be inside it to open there. */
  filesRoot?: string;
  isCollapsed: boolean;
  /** True when the chat sheet is narrower than 900px, so the overview floats over the chat when opened. */
  isNarrow?: boolean;
  /** True when the floating overlay is open on a narrow sheet. */
  isFloating?: boolean;
  onToggleCollapsed: () => void;
  onCloseFloating?: () => void;
  /** The top bar's overview toggle, which takes focus back when the card folds from its own button. */
  returnFocusTo?: RefObject<HTMLButtonElement | null>;
  onShowTab: (tab: "changes" | "files") => void;
  onOpenTask: (tab: TaskTab) => void;
  /** Stops a background agent that advertises cancel; receives the card's session id and resolves false after reporting failure. */
  onCancelTask?: (sessionId: string, task: OverviewTask) => Promise<boolean>;
  onOpenPage: (artifactId: string) => void;
  onOpenFile: (relative: string) => void;
  onOpenUrl: (url: string) => void;
}

type ChangeCountsOf = { added: number; removed: number };

/** "+42 −11" in the diff's colours. */
function ChangeCounts({ added, removed }: ChangeCountsOf) {
  return (
    <span className="shrink-0 font-mono text-caption">
      <span className="text-status-running">{`+${added}`}</span> <span className="text-danger">{`−${removed}`}</span>
    </span>
  );
}

const ROW =
  "focus-ring flex w-full min-h-8 items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-ui text-fg-secondary transition-colors hover:bg-surface-hover";
const STILL_ROW = "flex w-full min-h-8 items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-ui text-fg-secondary";
const ICON = "size-3.5 shrink-0 text-fg-muted";
const META = "shrink-0 text-caption text-fg-subtle";

/** A row's name and, under it, its second line. */
function Label({ name, detail, isMono = false }: { name: string; detail?: ReactNode; isMono?: boolean }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className={`truncate font-medium text-fg ${isMono ? "font-mono text-ui-sm" : ""}`}>{name}</span>
      {detail && <span className="truncate text-caption text-fg-subtle">{detail}</span>}
    </span>
  );
}

/** A section with a heading and, past `SECTION_CAP` rows, "Show N more". */
function Section({ id, title, count, children, aside }: { id: string; title: string; count?: number; children: ReactNode[]; aside?: ReactNode }) {
  const [isAll, setIsAll] = useState(false);
  const shown = isAll ? children : children.slice(0, SECTION_CAP);
  const hidden = children.length - shown.length;
  return (
    <section aria-labelledby={id} className="flex flex-col border-t border-border px-2 py-2.5 first:border-t-0">
      <div className="flex items-center justify-between">
        <h2 id={id} className="flex items-center gap-1.5 px-2 pt-0.5 pb-1.5 text-caption font-medium text-fg-muted">
          {title}
          {count !== undefined && count > 0 && <span className="font-normal text-fg-subtle">{count}</span>}
        </h2>
        {aside}
      </div>
      {shown}
      {hidden > 0 && (
        <button type="button" onClick={() => setIsAll(true)} className={`${ROW} min-h-7 text-ui-sm text-fg-muted`}>
          <ChevronDown aria-hidden="true" className={ICON} />
          {`Show ${hidden} more`}
        </button>
      )}
    </section>
  );
}

const TASK_ICON = { subagent: Users, shell: Terminal, tool: Wrench } as const;

/** The mark at a task's start: work in progress spins, a question waits, the end says how it went. */
function TaskState({ task }: { task: OverviewTask }) {
  // A quiet agent is not working as far as anyone can tell: no spinner, the same mark as a task that waits.
  if (task.status === "Quiet") return <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-status-attention" />;
  if (task.state === "running") return <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 text-status-running motion-safe:animate-spin" />;
  if (task.state === "needs-you") return <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-status-attention" />;
  if (task.state === "failed") return <X aria-hidden="true" className="size-3.5 shrink-0 text-danger" />;
  return <Check aria-hidden="true" className="size-3.5 shrink-0 text-fg-subtle" />;
}

function StopAgentTask({
  task,
  onCancelTask,
}: {
  task: OverviewTask;
  onCancelTask?: (task: OverviewTask) => Promise<boolean>;
}) {
  const [isStopping, setIsStopping] = useState(false);
  const cancel = task.cancel;

  useEffect(() => {
    if (!cancel || task.state !== "running") setIsStopping(false);
  }, [cancel, task.state]);

  if (!cancel || !onCancelTask || task.state !== "running") return null;
  const stop = () => {
    setIsStopping(true);
    void onCancelTask(task).then((stopped) => {
      if (!stopped) setIsStopping(false);
    });
  };
  return (
    <Button
      variant="outline"
      size="sm"
      aria-label={`Stop ${task.title}`}
      className="shrink-0"
      disabled={isStopping}
      onClick={stop}
    >
      {isStopping ? "Stopping…" : "Stop"}
    </Button>
  );
}

function TaskRowOf({
  task,
  onOpen,
  onCancelTask,
}: {
  task: OverviewTask;
  onOpen: (tab: TaskTab) => void;
  onCancelTask?: (task: OverviewTask) => Promise<boolean>;
}) {
  const isLive = task.state === "running" || task.state === "needs-you";
  const [isOpen, setIsOpen] = useState(false);
  const detailsId = useId();
  const now = useNow(1000, isLive && task.startedAt !== undefined);
  const elapsed = isLive && task.startedAt !== undefined ? formatElapsed(now - task.startedAt) : undefined;
  const Kind = TASK_ICON[task.kind];
  const statusWord = task.state === "failed" ? "Failed" : task.state === "needs-you" ? "Needs you" : task.status === "Quiet" ? "Quiet" : undefined;
  // A visible status word is read anyway; only a row without one spells the status out for a reader.
  const spokenKind = task.kind === "tool" ? "Tool" : task.kind === "shell" ? "Shell command" : "Subagent";
  const spokenStatus = statusWord === undefined ? (
    <span className="sr-only">{`${spokenKind}, ${task.status.toLowerCase()}.`}</span>
  ) : null;
  const label = (
    <>
      <TaskState task={task} />
      <Label name={task.title} detail={task.detail} isMono={task.kind === "shell"} />
      {statusWord ? (
        <span className={`shrink-0 text-caption ${task.state === "failed" ? "text-danger" : "text-status-attention"}`}>{statusWord}</span>
      ) : elapsed ? (
        <span className={`${META} font-mono tabular-nums`}>{elapsed}</span>
      ) : (
        <Kind aria-hidden="true" className={ICON} />
      )}
    </>
  );
  const { tab } = task;
  const activities = task.activities ?? [];
  // A background agent has no tab to open: its row opens its recent activity in place, rather than
  // offering a control that does nothing.
  if (tab === undefined) {
    const action = <StopAgentTask task={task} onCancelTask={onCancelTask} />;
    if (activities.length === 0) {
      return (
        <div className={STILL_ROW} title={task.detail ? `${task.title}: ${task.detail}` : task.title}>
          {label}
          {spokenStatus}
          {action}
        </div>
      );
    }
    return (
      <div className="flex w-full flex-col">
        <div className="flex w-full items-center gap-2">
          <button
            type="button"
            aria-expanded={isOpen}
            aria-controls={detailsId}
            onClick={() => setIsOpen((open) => !open)}
            title={task.detail ? `${task.title}: ${task.detail}` : task.title}
            className={`${ROW} min-w-0 flex-1`}
          >
            {label}
            {isOpen ? <ChevronDown aria-hidden="true" className={ICON} /> : <ChevronRight aria-hidden="true" className={ICON} />}
            {spokenStatus}
          </button>
          {action}
        </div>
        {isOpen && (
          <ul
            id={detailsId}
            aria-label={`Recent activity of ${task.title}`}
            className="mb-1 ml-8 flex flex-col gap-1 border-l border-border pl-3 text-caption text-fg-subtle"
          >
            {[...activities].reverse().map((activity, index) => (
              <li key={`${activity.name}-${index}`} className="min-w-0 break-words">
                <span className="text-fg-muted">{escapeVisible(activity.name)}</span>
                {activity.description && <span>: {escapeVisible(activity.description)}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }
  return (
    <button
      type="button"
      aria-label={`Open ${task.title}. ${task.kind === "subagent" ? "Subagent" : "Shell command"}, ${task.status.toLowerCase()}.`}
      onClick={() => onOpen(tab)}
      title={task.fullTitle}
      className={ROW}
    >
      {label}
    </button>
  );
}

/** Running and waiting tasks, failed ones after them, and the finished ones folded under "N finished". */
function RunningSection({
  overview,
  onOpenTask,
  onCancelTask,
}: {
  overview: Overview;
  onOpenTask: (tab: TaskTab) => void;
  onCancelTask?: (task: OverviewTask) => Promise<boolean>;
}) {
  const [isFinishedOpen, setIsFinishedOpen] = useState(false);
  const { tasks, finished } = overview;
  if (tasks.length === 0 && finished.length === 0) return null;
  // With nothing at work or failed, the finished ones are the section.
  if (tasks.length === 0) {
    return (
      <Section id="overview-finished" title="Finished" count={finished.length}>
        {finished.map((task) => (
          <TaskRowOf key={task.key} task={task} onOpen={onOpenTask} onCancelTask={onCancelTask} />
        ))}
      </Section>
    );
  }
  const rows = tasks.map((task) => (
    <TaskRowOf key={task.key} task={task} onOpen={onOpenTask} onCancelTask={onCancelTask} />
  ));
  if (finished.length > 0) {
    rows.push(
      <button
        key="finished"
        type="button"
        aria-expanded={isFinishedOpen}
        onClick={() => setIsFinishedOpen((open) => !open)}
        className={`${ROW} min-h-7 text-ui-sm text-fg-muted`}
      >
        {isFinishedOpen ? <ChevronDown aria-hidden="true" className={ICON} /> : <ChevronRight aria-hidden="true" className={ICON} />}
        {`${finished.length} finished`}
      </button>,
      ...(isFinishedOpen
        ? finished.map((task) => (
            <TaskRowOf key={task.key} task={task} onOpen={onOpenTask} onCancelTask={onCancelTask} />
          ))
        : []),
    );
  }
  return (
    <Section id="overview-running" title="Running" count={overview.runningCount}>
      {rows}
    </Section>
  );
}

function SourceRow({ path, isImage, filesRoot, onPreview, onOpenFile, onView }: {
  path: string;
  isImage: boolean;
  filesRoot?: string;
  onPreview: (path: string) => void;
  onOpenFile: (relative: string) => void;
  onView: (path: string) => void;
}) {
  const relative = filesRoot ? pathInFolder(path, filesRoot) : null;
  const Icon = isImage ? ImageIcon : FileText;
  const body = (
    <>
      <Icon aria-hidden="true" className={ICON} />
      <Label name={fileNameOf(path)} isMono={!isImage} />
      <span className={META}>{isImage ? "Image" : "File"}</span>
    </>
  );
  if (isImage) {
    return (
      <button type="button" title={path} onClick={() => onPreview(path)} className={ROW}>
        {body}
      </button>
    );
  }
  // A file outside the folder has no place in the Files panel; it opens in the attachment viewer.
  if (relative === null) {
    return (
      <button type="button" title={path} onClick={() => onView(path)} className={ROW}>
        {body}
      </button>
    );
  }
  return (
    <button type="button" title={path} onClick={() => onOpenFile(relative)} className={ROW}>
      {body}
    </button>
  );
}

function FileRow({ file, filesRoot, onOpenFile }: { file: CreatedFile; filesRoot?: string; onOpenFile: (relative: string) => void }) {
  const { name, where } = fileNameAndFolder(file.path, filesRoot ?? "");
  const relative = filesRoot ? pathInFolder(file.path, filesRoot) : null;
  const body = (
    <>
      <FileText aria-hidden="true" className={ICON} />
      <Label name={name} detail={where ? `New file · ${where}` : "New file"} isMono />
      {file.at !== null && <span className={META}>{formatRelativeTime(file.at)}</span>}
    </>
  );
  return relative === null ? (
    <div title={file.path} className={STILL_ROW}>
      {body}
    </div>
  ) : (
    <button type="button" title={file.path} onClick={() => onOpenFile(relative)} className={ROW}>
      {body}
    </button>
  );
}

const PULL_REQUEST_ICON: Record<PullRequestLook, typeof GitPullRequest> = {
  open: GitPullRequest,
  failing: GitPullRequest,
  draft: GitPullRequestDraft,
  merged: GitMerge,
  closed: GitPullRequestClosed,
};

/** The session's overview beside the chat: where it works, what runs, what it read and made, and its pull request. */
export function OverviewCard({
  overview,
  sessionId,
  agentName,
  changes,
  folderName,
  branch,
  filesRoot,
  isCollapsed,
  isNarrow = false,
  isFloating = false,
  onToggleCollapsed,
  onCloseFloating,
  returnFocusTo,
  onShowTab,
  onOpenTask,
  onCancelTask,
  onOpenPage,
  onOpenFile,
  onOpenUrl,
}: OverviewCardProps) {
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [viewPath, setViewPath] = useState<string | null>(null);
  const cardRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!isNarrow || !isFloating || !onCloseFloating) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (cardRef.current?.contains(target) || returnFocusTo?.current?.contains(target)) return;
      onCloseFloating();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onCloseFloating?.();
      returnFocusTo?.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isNarrow, isFloating, onCloseFloating, returnFocusTo]);

  const isVisible = isNarrow ? isFloating : !isCollapsed;
  if (!isVisible) return null;

  const close = () => {
    if (isNarrow) onCloseFloating?.();
    else onToggleCollapsed();
    returnFocusTo?.current?.focus();
  };
  const closeOnEscape = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || !isNarrow) return;
    event.stopPropagation();
    close();
  };

  const environment = [
    changes !== null && (
      <button key="changes" type="button" onClick={() => onShowTab("changes")} className={ROW}>
        <FileDiff aria-hidden="true" className={ICON} />
        <Label name="Changes" />
        {/* Nothing while the counts are read, so the row never says "None yet" of a session that changed things. */}
        {changes && (changes.added === 0 && changes.removed === 0 ? <span className={META}>None yet</span> : <ChangeCounts {...changes} />)}
        <ChevronRight aria-hidden="true" className={ICON} />
      </button>
    ),
    folderName && (
      <button key="files" type="button" onClick={() => onShowTab("files")} className={ROW}>
        <Folder aria-hidden="true" className={ICON} />
        <Label name="Files" />
        <span className={`${META} max-w-32 truncate`}>{folderName}</span>
        <ChevronRight aria-hidden="true" className={ICON} />
      </button>
    ),
    branch && changes !== null && (
      <button key="branch" type="button" onClick={() => onShowTab("changes")} className={ROW}>
        <GitBranch aria-hidden="true" className={ICON} />
        <Label name={branch} isMono />
        <ChevronRight aria-hidden="true" className={ICON} />
      </button>
    ),
  ].filter(Boolean) as ReactNode[];

  const outputRows = [
    ...overview.pages.map((page) => (
      <button key={page.id} type="button" onClick={() => onOpenPage(page.id)} className={ROW}>
        <PanelsTopLeft aria-hidden="true" className={ICON} />
        <Label name={page.title} detail={`Page · version ${newestVersion(page)}`} />
        <span className={META}>{formatRelativeTime(page.versions.find((version) => version.n === newestVersion(page))?.at ?? 0)}</span>
      </button>
    )),
    ...overview.files.map((file) => <FileRow key={file.path} file={file} filesRoot={filesRoot} onOpenFile={onOpenFile} />),
  ];

  const pullRequestRows = overview.pullRequests.map((pullRequest) => (
    <PullRequestRow key={pullRequest.url} pullRequest={pullRequest} onOpenUrl={onOpenUrl} />
  ));

  return (
    <>
      <section
        ref={cardRef}
        aria-label="Session overview"
        onKeyDown={closeOnEscape}
        className={`w-72 shrink-0 flex flex-col overflow-y-auto ${
          // Docked on wide sheets; floating over the chat when opened on a narrow sheet (< 900px).
          isNarrow
            ? "absolute top-4 right-4 z-30 max-h-[calc(100%-2rem)] max-w-[calc(100%-2rem)] self-start rounded-panel border border-border bg-surface-3 shadow-popover"
            : "self-stretch border-l border-border"
        }`}
      >
        <Section
          id="overview-environment"
          title="Environment"
          aside={
            <IconButton
              label="Collapse session overview"
              size="sm"
              className="-mt-1 mr-0.5"
              onClick={close}
            >
              <ChevronUp aria-hidden="true" className="size-3.5" />
            </IconButton>
          }
        >
          {environment}
        </Section>
        <RunningSection
          overview={overview}
          onOpenTask={onOpenTask}
          onCancelTask={onCancelTask ? (task) => onCancelTask(sessionId, task) : undefined}
        />
        {overview.sources.length > 0 && (
          <Section id="overview-sources" title="Sources" count={overview.sources.length}>
            {overview.sources.map((source) => (
              <SourceRow key={source.path} {...source} filesRoot={filesRoot} onPreview={setPreviewPath} onOpenFile={onOpenFile} onView={setViewPath} />
            ))}
          </Section>
        )}
        <Section id="overview-output" title="Output" count={outputRows.length}>
          {outputRows.length > 0
            ? outputRows
            : [
                <p key="empty" className="px-2 pb-1 text-ui-sm text-fg-muted">
                  {`Nothing yet. Pages and files ${agentName} makes in this session show here.`}
                </p>,
              ]}
        </Section>
        {pullRequestRows.length > 0 && (
          <Section
            id="overview-pull-request"
            title={pullRequestRows.length > 1 ? "Pull requests" : "Pull request"}
            count={pullRequestRows.length > 1 ? pullRequestRows.length : undefined}
          >
            {pullRequestRows}
          </Section>
        )}
      </section>
      {previewPath && <ImagePreviewDialog path={previewPath} onClose={() => setPreviewPath(null)} />}
      {viewPath && <AttachmentViewDialog sessionId={sessionId} path={viewPath} onClose={() => setViewPath(null)} />}
    </>
  );
}

const CHECKS_TONE: Record<PullRequestChecksTone, string> = {
  failing: "text-danger",
  running: "text-status-attention",
  passing: "text-status-running",
};

const CHECKS_DOT: Record<Exclude<PullRequestChecksTone, "passing">, string> = {
  failing: "bg-danger",
  running: "bg-status-attention motion-safe:animate-pulse",
};

/** One pull request of the session; a click opens it on GitHub. */
function PullRequestRow({ pullRequest, onOpenUrl }: { pullRequest: PullRequestStatus; onOpenUrl: (url: string) => void }) {
  const look = pullRequestLook(pullRequest);
  const PullRequestIcon = PULL_REQUEST_ICON[look];
  const checks = pullRequestChecksSummary(pullRequest);
  const detail = (
    <span className="inline-flex min-w-0 items-center gap-1">
      <span className="shrink-0">{`#${pullRequest.number} · ${pullRequestStateWord(pullRequest)}`}</span>
      {checks && (
        <>
          <span aria-hidden="true" className="shrink-0">·</span>
          <span className={`inline-flex shrink-0 items-center gap-1 font-medium tabular-nums ${CHECKS_TONE[checks.tone]}`}>
            {checks.tone === "passing" ? (
              <Check size={11} aria-hidden="true" className="shrink-0" />
            ) : (
              <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${CHECKS_DOT[checks.tone]}`} />
            )}
            {checks.label}
          </span>
        </>
      )}
      {pullRequest.stale && <span className="shrink-0 text-fg-subtle">· not refreshed</span>}
    </span>
  );
  return (
    <button
      type="button"
      aria-label={`Open pull request ${pullRequest.number} in your browser. ${pullRequestLine(pullRequest)}.`}
      onClick={() => onOpenUrl(pullRequest.url)}
      className={ROW}
    >
      <PullRequestIcon aria-hidden="true" className={`size-3.5 shrink-0 ${LOOK_STYLE[look]}`} />
      <Label name={pullRequest.title} detail={detail} />
      <ExternalLink aria-hidden="true" className={ICON} />
    </button>
  );
}
