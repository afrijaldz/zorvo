import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ActionCard } from "../components/ActionCard";
import { ElicitationCard } from "../components/chat/ElicitationCard";
import { toElicitationCard } from "../lib/acp-elicitation";
import { applyAcpV2Update } from "../lib/acp-v2-events";
import { applyV2PermissionRequest } from "../lib/acp-v2-permission";
import { columnRequest, openFormPrompt } from "../lib/compare-column";
import { rowFactsOf, rowStatus } from "../lib/compare-run";
import { isWaitingForAnswer } from "../lib/session-start";
import type { Session } from "../types";

const ctx = { sessionId: "parent", now: 1000, createId: (prefix: string) => prefix };
const tool = { toolCallId: "job", title: "Run tests", kind: "execute", status: "in_progress" };
const request = {
  protocol: "v2" as const,
  requestId: "req",
  title: "Approve the release check?",
  description: "This checks a production build.",
  toolCall: tool,
  subject: { type: "tool_call", toolCall: tool },
  options: [{ kind: "allow_once", optionId: "accept", name: "Allow once" }],
};

describe("v2 permissions", () => {
  it("applies a subject patch to the stored tool and preserves omitted fields", () => {
    const messages = applyAcpV2Update([], { ...tool, sessionUpdate: "tool_call_update" }, ctx);
    const patch = { type: "tool_call", toolCall: { toolCallId: "job", status: "paused" } };
    const result = applyV2PermissionRequest(messages, { ...request, subject: patch }, ctx);
    expect(result[0].tools).toMatchObject([{ id: "job", name: "Run tests", status: "paused" }]);
    expect(messages[0].tools?.[0].status).toBe("running");
    expect(result[0].actionCard?.prompt).toContain(request.title);
  });

  it("creates a new tool from its first subject and keeps the request visible while idle", () => {
    const result = applyV2PermissionRequest([], request, ctx);
    expect(result[0].tools).toMatchObject([{ id: "job", name: "Run tests", status: "running" }]);
    const session = { status: "running" } as Session;
    expect(isWaitingForAnswer(session, result, () => false)).toBe(true);
    expect(isWaitingForAnswer({ ...session, status: "terminated" }, result, () => false)).toBe(false);
  });

  it("keeps child permission text and identity separate from a parent tool with the same id", () => {
    const parent = applyAcpV2Update([], { ...tool, sessionUpdate: "tool_call_update" }, ctx);
    const patch = { ...tool, title: "Check the package", status: "paused" };
    const result = applyV2PermissionRequest(parent, {
      ...request,
      childSessionId: "worker-2",
      toolCall: patch,
      subject: { type: "tool_call", toolCall: patch },
    }, ctx);
    expect(result[0].tools).toBe(parent[0].tools);
    const card = result[0].actionCard!;
    expect(card).toMatchObject({ sessionId: "parent", childSessionId: "worker-2", requestId: "req" });
    render(<ActionCard card={card} agentName="Codex" />);
    expect(screen.getByText("worker-2")).toBeInTheDocument();
    expect(document.body).toHaveTextContent(request.title);
    expect(document.body).toHaveTextContent(request.description);
    expect(document.body).toHaveTextContent(patch.title);
  });

  it("does not create a tool for a command subject", () => {
    const rawInput = { command: "pnpm build", cwd: "/project" };
    const result = applyV2PermissionRequest([], {
      ...request,
      subject: { type: "command", ...rawInput },
      toolCall: { ...tool, rawInput },
    }, ctx);
    expect(result[0].tools).toBeUndefined();
    expect(result[0].actionCard?.commandSnippet).toBe("pnpm build");
    expect(result[0].actionCard?.prompt).toContain("/project");
  });

  it("keeps a child approval visible in Compare after a newer prompt and opens the full request", () => {
    const messages = applyV2PermissionRequest([], {
      ...request,
      childSessionId: "worker-2",
      options: [...request.options, { kind: "reject_once", optionId: "deny", name: "Deny" }],
    }, ctx);
    const session = { id: "parent", status: "running" } as Session;
    const [row] = rowFactsOf({ id: "run", name: "Compare", sessions: [session] }, {
      isBusy: () => false,
      transcripts: { parent: [...messages, { role: "user", id: "p", content: "Next", timestamp: 2000 }] },
      failedTurns: {},
      signInNeeded: new Map(),
    });
    expect(rowStatus(row)).toBe("needs-you");
    const summary = columnRequest(row.pendingCard, null);
    expect(summary?.kind).toBe("open");
    expect(summary?.line).toContain("worker-2");
    expect(summary?.line).toContain(request.title);
  });

  it("retains the reason when a child asks a structured question", () => {
    const _meta = {
      qwenInteractionKind: "user_question",
      qwenQuestions: [{ question: "Which target?", options: [{ label: "Web" }, { label: "Desktop" }] }],
    };
    const question = { ...tool, _meta };
    const [message] = applyV2PermissionRequest([], {
      ...request,
      childSessionId: "worker-2",
      toolCall: question,
      subject: { type: "tool_call", toolCall: question },
    }, ctx);
    render(<ActionCard card={message.actionCard!} agentName="Qwen" />);
    expect(screen.getByText("worker-2")).toBeInTheDocument();
    expect(document.body).toHaveTextContent(request.description);
    expect(document.body).toHaveTextContent("Which target?");
  });

  it("attributes an elicitation to the requesting child while keeping the parent as the reply route", () => {
    const form = { mode: "form", fields: [], message: "Which branch?" };
    const card = toElicitationCard("parent", "key", form, 10, "worker-2")!;
    expect(card).toMatchObject({ sessionId: "parent", childSessionId: "worker-2" });
    render(<ElicitationCard card={card} agentName="Codex" />);
    expect(screen.getByText("worker-2")).toBeInTheDocument();
    expect(screen.getByText("Which branch?")).toBeInTheDocument();
    const preview = openFormPrompt([{ role: "agent", id: "e", content: "", timestamp: 10, elicitation: card }]);
    expect(preview).toContain("worker-2");
    expect(preview).toContain("Which branch?");
  });
});
