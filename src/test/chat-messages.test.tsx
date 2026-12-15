import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { MessageRow, type MessageRowProps } from "../components/chat/MessageRow";
import { SelectionToolbar } from "../components/chat/SelectionToolbar";
import type { ChatMessage } from "../components/ChatCanvas";
import type { ActionCard } from "../types";

const HOUR_AGO = Date.now() - 60 * 60 * 1000;

function renderRow(message: ChatMessage, overrides: Partial<MessageRowProps> = {}) {
  const props: MessageRowProps = {
    message,
    agentName: "Claude Code",
    agentProfileId: "claude-acp",
    isLast: true,
    isCurrentTurn: false,
    showActions: true,
    copied: false,
    speaking: false,
    readAloudSupported: false,
    onCopy: vi.fn(),
    onFork: vi.fn(),
    onRewind: vi.fn(),
    onToggleReadAloud: vi.fn(),
    ...overrides,
  };
  render(<MessageRow {...props} />);
  return screen.getByTestId(`chat-message-${message.id}`);
}

const mine: ChatMessage = { id: "u-1", role: "user", content: "Show the status as words.", timestamp: HOUR_AGO };
const reply: ChatMessage = { id: "a-1", role: "agent", content: "Updating the row now.", timestamp: HOUR_AGO, isComplete: true };

describe("messages, as drawn", () => {
  it("draws your message as a soft 14px-radius fill with no edge, with no time under it", () => {
    const row = renderRow(mine);
    const bubble = within(row).getByText("Show the status as words.").closest("[data-selectable-text]") as HTMLElement;
    expect(bubble).toHaveClass("px-3.5", "py-2.5", "rounded-[14px]", "bg-chip", "text-body", "text-fg", "max-w-[80%]");
    expect(bubble).not.toHaveClass("border");
    expect(within(row).queryByText("1 hour ago")).toBeNull();
    // The time is not lost: the bubble's tooltip says it.
    expect(bubble.getAttribute("title")).toBe("1 hour ago");
    expect(within(row).getByRole("button", { name: "Copy message" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Rewind to here" })).toBeInTheDocument();
  });

  it("heads the agent's reply with its tile, its name at 12px/500 and the time in fg-subtle", () => {
    const row = renderRow(reply);
    const name = within(row).getByText("Claude Code");
    expect(name).toHaveClass("text-ui-sm", "font-medium", "text-fg");
    expect(name.previousElementSibling).toHaveClass("size-[22px]", "bg-chip");
    expect(within(row).getByText("1 hour ago")).toHaveClass("text-caption", "text-fg-subtle");
    const header = name.parentElement as HTMLElement;
    expect(header).toHaveClass("gap-2", "mb-2");
  });

  it("puts no box and no hover fill under an ended reply, with its actions as 24px secondary icons", () => {
    const row = renderRow(reply);
    const body = row.querySelector("[data-message-body]") as HTMLElement;
    // No class of the reply or anything in it fills a background under the pointer.
    for (const element of [body, ...body.querySelectorAll("*")]) {
      expect(element.getAttribute("class") ?? "", element.tagName).not.toMatch(/(^|\s)(group-)?hover:bg-/);
    }
    expect(body).not.toHaveClass("p-3");
    expect(body).not.toHaveClass("-mx-3");
    const actions = within(row).getAllByRole("button").map((button) => button.getAttribute("aria-label"));
    expect(actions).toEqual(["Copy message", "Fork from here"]);
    for (const button of within(row).getAllByRole("button")) {
      expect(button).toHaveClass("h-7", "w-7", "text-fg-secondary");
    }
  });

  it("puts no hover fill on a reply whose card still waits for an answer", () => {
    const card: ActionCard = {
      id: "c-1",
      sessionId: "s-1",
      title: "Permission requested",
      prompt: "Edit src/main.ts",
      status: "pending",
      timestamp: HOUR_AGO,
      requestId: 1,
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
    };
    const row = renderRow({ ...reply, isComplete: false, actionCard: card }, { showActions: false });
    expect(row.querySelector(".group-hover\\:bg-surface-2")).toBeNull();
    expect(screen.getByTestId("action-card-c-1").className).not.toContain("bg-surface-1");
  });

  it("shows a quiet note under a slash command that ended with no reply", () => {
    const row = renderRow({ ...mine, content: "/init", emptyCommandReply: true }, { agentName: "OpenCode" });
    const note = within(row).getByRole("note");
    expect(note).toHaveTextContent("OpenCode sent no reply to this command. Try a regular message if you expected output.");
    expect(note).toHaveClass("text-ui-sm", "text-fg-muted");

    const plainRow = renderRow({ ...mine, id: "u-2", content: "/init" }, { agentName: "OpenCode" });
    expect(within(plainRow).queryByRole("note")).toBeNull();

    // OpenCode's adapter ends a slash command's turn before the work it started.
    const openCodeRow = renderRow({ ...mine, id: "u-3", content: "/init", emptyCommandReply: true }, { agentName: "OpenCode", agentProfileId: "opencode" });
    expect(within(openCodeRow).getByRole("note")).toHaveTextContent(
      "OpenCode may still be working on this in the background. New output will appear here.",
    );
  });

  it("draws a compaction as a quiet divider, with no reply header or actions", () => {
    const row = renderRow({
      id: "a-9",
      role: "agent",
      content: "",
      timestamp: HOUR_AGO,
      isComplete: true,
      compaction: { messageId: "msg-c" },
    });

    expect(within(row).getByRole("note")).toHaveTextContent("Context compacted");
    expect(within(row).queryByText("Claude Code")).toBeNull();
    expect(within(row).queryByRole("button", { name: "Copy message" })).toBeNull();
  });

  it("opens a compaction's summary under its line", () => {
    const row = renderRow({
      id: "a-10",
      role: "agent",
      content: "",
      timestamp: HOUR_AGO,
      isComplete: true,
      compaction: { messageId: "msg-c", status: "completed", summary: "## Objective\n\nKeep the parser." },
    });

    expect(within(row).getByRole("note")).toHaveTextContent("Context compacted");
    expect(within(row).getByText("Summary")).toBeInTheDocument();
    expect(within(row).getByText("Objective")).toBeInTheDocument();
  });

  it("draws a note as a quiet line, never a reply", () => {
    const row = renderRow({
      id: "a-11",
      role: "agent",
      content: "",
      timestamp: HOUR_AGO,
      isComplete: true,
      note: { key: "goal:g", text: "Goal: ship it" },
    });

    expect(within(row).getByRole("note")).toHaveTextContent("Goal: ship it");
    expect(within(row).queryByText("Claude Code")).toBeNull();
  });
});

describe("the Reply toolbar, as drawn", () => {
  it("is a 2px-padded panel with a 28px Reply in fg", () => {
    render(<SelectionToolbar selection={{ text: "status words", isCode: false, rect: null }} onReply={vi.fn()} />);
    const toolbar = screen.getByRole("toolbar", { name: "Selected text" });
    expect(toolbar).toHaveClass("p-1", "rounded-panel", "border-border", "bg-surface-3", "shadow-popover");
    const reply = within(toolbar).getByRole("button", { name: "Reply" });
    expect(reply).toHaveClass("h-7", "font-normal");
    // The canvas draws Reply at 13px, so the label carries the size a 28px button no longer has.
    expect(within(reply).getByText("Reply")).toHaveClass("text-ui", "text-fg");
  });
});

describe("ACP v2 non-reply rows", () => {
  it("draws an agent terminal as a display-only terminal block", () => {
    const row = renderRow({
      id: "term-row",
      role: "agent",
      content: "",
      timestamp: HOUR_AGO,
      isComplete: true,
      terminal: {
        terminalId: "term-1",
        command: "cargo test",
        output: Buffer.from("12 passed\n", "utf8").toString("base64"),
      },
    });
    expect(within(row).getByRole("region", { name: "Terminal cargo test" })).toBeInTheDocument();
    expect(within(row).getByLabelText("Terminal output")).toHaveTextContent("12 passed");
    expect(within(row).queryByRole("button", { name: "Copy message" })).toBeNull();
  });

  it("draws a session-directed message as a note between sessions", () => {
    const row = renderRow({
      id: "sm-row",
      role: "agent",
      content: "Please check the tests",
      timestamp: HOUR_AGO,
      isComplete: true,
      sessionMessage: {
        messageId: "sm-1",
        senderSessionId: "parent",
        recipientSessionId: "child",
      },
    });
    const note = within(row).getByRole("note", { name: "Message between sessions" });
    expect(note).toHaveTextContent("Message between sessions");
    expect(note).toHaveTextContent("Please check the tests");
    expect(within(row).queryByRole("button", { name: "Copy message" })).toBeNull();
  });
});
