import type { ClientSettings } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { EnvironmentRow } from "../components/settings/EnvironmentRow";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { updateClientSettings } from "../hooks/useSettings";

type Preference = ClientSettings["cloudLoadPreference"];

export function CloudLoadPreference({
  items,
  value,
  disabled,
}: {
  items: ReadonlyArray<{ value: Exclude<Preference, "fallback">; label: string }>;
  value: Preference;
  disabled: boolean;
}) {
  const gt = useGT();
  const options = [...items, { value: "fallback" as const, label: gt`Fallback only` }];
  return (
    <EnvironmentRow
      kind="cloud"
      label={gt`Cloud`}
      subtitle={gt`Uses Boat credits`}
      detail={
        <p className="text-xs text-muted-foreground">
          {gt`Fallback only starts a VM when every eligible machine is at capacity. Cloud threads can include local changes.`}
        </p>
      }
    >
      <Select<Preference>
        items={options}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next !== null) updateClientSettings({ cloudLoadPreference: next });
        }}
      >
        <SelectTrigger size="xs" className="w-32" aria-label={gt`Cloud load preference`}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {options.map(({ value, label }) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </EnvironmentRow>
  );
}
