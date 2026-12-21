import { useEffect, useId, useRef } from "react";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useLatest } from "../hooks/useLatest";
import type { useAcpLogin } from "../hooks/useAcpLogin";
import { ElicitationCard } from "./chat/ElicitationCard";
import { Button } from "./ui/Button";

interface LoginPagesProps {
  agentName: string;
  profileId: string;
  login: ReturnType<typeof useAcpLogin>;
  onCancel: () => void;
}

/** A login's links stay in this dialog and never become messages in a chat. */
export function LoginPagesDialog({ agentName, profileId, login, onCancel }: LoginPagesProps) {
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const cancel = useLatest(onCancel);
  useFocusTrap(dialog);

  useEffect(() => {
    dialog.current?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancel.current();
      }
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [cancel]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay px-4">
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}
        className="max-h-[85vh] w-full max-w-lg overflow-auto rounded-xl border border-border bg-surface-2 p-5 text-fg-secondary shadow-dialog focus:outline-none">
        <h2 id={titleId} className="text-base font-semibold text-fg">Sign in to {agentName}</h2>
        {login.pages.map((page) => (
          <div key={page.key}>
            <ElicitationCard
              card={page}
              agentName={agentName}
              agentProfileId={profileId}
              disabled={page.busy}
              onAnswer={login.actOnPage}
              onReopen={(key) => void login.actOnPage(key)}
            />
            {page.error && <p role="alert" className="text-ui-sm text-danger">{page.error}</p>}
          </div>
        ))}
        <div className="flex justify-end border-t border-border pt-3">
          <Button variant="ghost" onClick={onCancel}>Cancel sign-in</Button>
        </div>
      </div>
    </div>
  );
}
