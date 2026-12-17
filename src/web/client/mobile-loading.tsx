import React from "react";

/** Non-modal: tabs, the composer and already visible rows stay usable. */
export function MobileLoading({ children, inline = false }: { children: React.ReactNode; inline?: boolean }): React.ReactElement {
  return <div className={`m-loading${inline ? " inline" : ""}`} role="status" aria-live="polite">
    <span className="m-spin" aria-hidden="true" />{children}
  </div>;
}
