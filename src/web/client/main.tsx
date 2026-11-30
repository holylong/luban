import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { DesktopApp } from "./desktop";
import { WorkbenchBoundary } from "./error-boundary";
import { installRendererErrorReporting } from "./renderer-errors";
import "./styles.css";
import "./desktop.css";

// Before the first render: anything the tree throws later has to be in the log
// by the time the window goes blank.
installRendererErrorReporting();

const container = document.getElementById("root");
if (!container) throw new Error("missing #root container");
createRoot(container).render(
  <React.StrictMode>
    <WorkbenchBoundary>
      {new URLSearchParams(window.location.search).has("desktop") ? <DesktopApp /> : <App />}
    </WorkbenchBoundary>
  </React.StrictMode>,
);
