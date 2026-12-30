import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { ChatApp } from "./chat";
import { DesktopApp } from "./desktop";
import { WorkbenchBoundary } from "./error-boundary";
import { installRendererErrorReporting } from "./renderer-errors";
import "./styles.css";
import "./desktop.css";
import "./chat.css";

const params = new URLSearchParams(window.location.search);
const desktop = params.has("desktop");
const workbench = params.has("workbench");

function openWorkbench() {
  // The server has already exchanged any startup token for a cookie.
  window.location.assign(desktop ? "?desktop=1&workbench=1" : "?workbench=1");
}

function Surface() {
  React.useEffect(() => {
    if (!desktop || workbench) return;
    return window.lubanDesktop?.onOpenRecentFile?.(path => {
      sessionStorage.setItem("luban.openRecent", path);
      openWorkbench();
    });
  }, []);
  if (workbench) return desktop ? <DesktopApp /> : <App />;
  return <ChatApp workbench={openWorkbench} />;
}

// Before the first render: anything the tree throws later has to be in the log
// by the time the window goes blank.
installRendererErrorReporting();

const container = document.getElementById("root");
if (!container) throw new Error("missing #root container");
if (window.lubanDesktop?.isDsh) container.classList.add("desktop-dsh");
createRoot(container).render(
  <React.StrictMode>
    <WorkbenchBoundary>
      <Surface />
    </WorkbenchBoundary>
  </React.StrictMode>,
);
