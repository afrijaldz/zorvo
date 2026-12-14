import { useId } from "react";
import { SettingsGroup, SettingsRow } from "./SettingsGroup";

export interface AcpV2SettingProps {
  isOn: boolean;
  onChange: (isOn: boolean) => void;
}

/**
 * Whether Zorvo asks agents for ACP v2 when they support it. Preview: an agent
 * that selects v1, or does not offer v2, stays on v1. The choice is read when a
 * session opens, so it applies to sessions started or reopened from then on.
 */
export function AcpV2Setting({ isOn, onChange }: AcpV2SettingProps) {
  const labelId = useId();
  const descriptionId = useId();
  return (
    <SettingsGroup heading="Agent protocol">
      <SettingsRow
        label={<span id={labelId}>Use ACP v2 when the agent offers it</span>}
        description={
          <span id={descriptionId}>
            Preview. Agents that select v1, or do not offer v2, stay on v1. Applies to sessions you start or reopen
            from now on.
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
