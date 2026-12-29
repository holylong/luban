import { useCallback, useImperativeHandle, useRef, type RefObject } from "react";
import { useInput } from "ink";

export type DialogInput = Parameters<typeof useInput>[0];

/** Hand off the app's existing input listener at commit time. Ink installs
 * standalone listeners in a passive effect, after the dialog is visible. */
export function useDialogInput(owner: RefObject<DialogInput | null> | undefined, handler: DialogInput): void {
  // A quick paste after a step change must reach the field now on screen,
  // even before Ink's passive listener effects have run.
  const local = useRef<DialogInput | null>(null);
  useImperativeHandle(owner ?? local, () => handler);
  useInput(useCallback<DialogInput>((input, key) => local.current?.(input, key), []), { isActive: !owner });
}
