import { field } from "./field.js";
import { useEffect, useState } from "react";
import {
  Checkbox as AriaCheckbox,
  CheckboxGroup as AriaCheckboxGroup,
  Label,
} from "react-aria-components";
import { cn } from "tailwind-variants";

type CheckboxGroupProps<T extends string> = {
  name: string;
  label: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: ReadonlyArray<T>;
  onChange: (value: ReadonlyArray<T>) => void;
  "data-testid"?: string;
};

/**
 * A labelled row of checkboxes that posts one `name` entry per ticked option. It sets no native
 * `required`: React Aria marks every box required while none is ticked, and before hydration that
 * would make the browser demand all of them. The server checks the selection instead.
 */
export const CheckboxGroup = <T extends string>({
  name,
  label,
  options,
  value,
  onChange,
  "data-testid": pwid,
}: CheckboxGroupProps<T>) => {
  const f = field();
  const ticked = usePreHydrationTicks(name, options);
  // A controlled caller owns the state, so hand it the boxes ticked before hydration.
  useEffect(() => {
    if (ticked.length > 0 && value.length === 0) onChange(ticked);
  }, []);
  return (
    <AriaCheckboxGroup
      name={name}
      value={[...value]}
      onChange={(selected) =>
        onChange(options.flatMap((o) => (selected.includes(o.value) ? [o.value] : [])))
      }
      className={f.root()}
      data-testid={pwid}
    >
      <Label className={f.label()}>{label}</Label>
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        {options.map((option) => (
          <AriaCheckbox
            key={option.value}
            value={option.value}
            className={cn(
              "group inline-flex cursor-pointer items-center gap-2 text-sm text-primary",
              "data-focus-visible:outline-hidden",
            )}
          >
            <span
              aria-hidden
              className="pointer-events-none flex h-5 w-5 items-center justify-center rounded border border-overlay/20 bg-card transition-colors group-data-focus-visible:ring-2 group-data-focus-visible:ring-accent/60 group-data-selected:border-accent group-data-selected:bg-accent"
            >
              <svg
                viewBox="0 0 18 18"
                className="h-3.5 w-3.5 fill-none stroke-white stroke-3 opacity-0 group-data-selected:opacity-100"
              >
                <polyline points="2 9 7 14 16 4" />
              </svg>
            </span>
            {option.label}
          </AriaCheckbox>
        ))}
      </div>
    </AriaCheckboxGroup>
  );
};

/**
 * Reads which boxes the visitor ticked in the server-rendered form before hydration, as
 * `usePreHydrationValue` in Input does for text: hydration would otherwise clear them.
 */
function usePreHydrationTicks<T extends string>(
  name: string,
  options: ReadonlyArray<{ value: T }>,
): ReadonlyArray<T> {
  const [ticked] = useState<ReadonlyArray<T>>(() => {
    if (typeof document === "undefined") return [];
    const checked = new Set(
      Array.from(
        document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]:checked`),
        (input) => input.value,
      ),
    );
    return options.flatMap((o) => (checked.has(o.value) ? [o.value] : []));
  });
  return ticked;
}
