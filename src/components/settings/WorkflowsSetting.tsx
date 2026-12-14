import { useId } from "react";
import { SettingsGroup, SettingsRow } from "./SettingsGroup";

export interface WorkflowsSettingProps {
  isOn: boolean;
  onChange: (isOn: boolean) => void;
}

/**
 * Whether sessions start with the agent's dynamic workflows on. Claude Code
 * takes it as its Ultracode setting and Qwen Code as its Workflow mode; both
 * read it when a session opens, which the description says. Zorvo passes it
 * per launch and never edits either agent's settings file.
 */
export function WorkflowsSetting({ isOn, onChange }: WorkflowsSettingProps) {
  const labelId = useId();
  const descriptionId = useId();
  return (
    <SettingsGroup heading="Workflows">
      <SettingsRow
        label={<span id={labelId}>Let agents run dynamic workflows</span>}
        description={
          <span id={descriptionId}>
            Turns Claude Code's Ultracode and Qwen Code's Workflow on or off in sessions Zorvo starts, even when the
            agent itself has them on. Applies to sessions you start or reopen from now on, and does not change the
            agents' own settings files.
          </span>
        }
        control={
          <button
            type="button"
            role="switch"
            aria-checked={isOn}
            aria-labelledby={labelId}
            aria-describedby={descriptionId}
            onClick={() => onChange(!isOn)}
            className="focus-ring rounded-full"
          >
            <span
              aria-hidden="true"
              className={`relative block h-4 w-7 rounded-full transition-colors ${isOn ? "bg-fg" : "bg-border-strong"}`}
            >
              <span
                className={`absolute left-0 top-0.5 h-3 w-3 rounded-full transition-transform ${isOn ? "translate-x-3.5 bg-ground" : "translate-x-0.5 bg-fg"}`}
              />
            </span>
          </button>
        }
      />
    </SettingsGroup>
  );
}
