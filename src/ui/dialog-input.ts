import { useImperativeHandle, type RefObject } from "react";
import { useInput } from "ink";

export type DialogInput = Parameters<typeof useInput>[0];

/** Hand off the app's existing input listener at commit time. Ink installs
 * standalone listeners in a passive effect, after the dialog is visible. */
export function useDialogInput(owner: RefObject<DialogInput | null> | undefined, handler: DialogInput): void {
  useImperativeHandle(owner, () => handler);
  useInput(handler, { isActive: !owner });
}
