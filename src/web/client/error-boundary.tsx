import React from "react";
import { clearRendererErrors, describeCause, recordRendererError } from "./renderer-errors";

interface Failure { text: string; stack?: string }

interface Props { children: React.ReactNode }

interface State { failure?: Failure }

/**
 * One React tree paints the whole workbench. Without this boundary an exception
 * thrown by any row — a tool card with an unexpected payload, a half-written
 * saved session, a plan step — unmounts everything and the user is left with a
 * blank window and the native menu, with no way to tell what happened and
 * nothing to click.
 *
 * The boundary keeps the window alive, says what broke, and offers the two
 * recoveries that can actually work: re-render (a transient failure) or reload
 * the page (a poisoned module state).
 */
export class WorkbenchBoundary extends React.Component<Props, State> {
  state: State = {};

  static getDerivedStateFromError(cause: unknown): State {
    return { failure: { text: describeCause(cause) } };
  }

  componentDidCatch(cause: unknown, info: React.ErrorInfo): void {
    // Report once, with the component stack: that is the line that names the
    // row that threw, and it goes to desktop.log through the bridge.
    const record = recordRendererError(cause, { componentStack: info.componentStack ?? undefined });
    this.setState({ failure: { text: record.text, stack: record.stack } });
  }

  private retry = (): void => {
    clearRendererErrors();
    this.setState({ failure: undefined });
  };

  private reload = (): void => {
    window.location.reload();
  };

  private copy = (): void => {
    const text = this.state.failure ? `${this.state.failure.text}\n\n${this.state.failure.stack ?? ""}` : "";
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  };

  render(): React.ReactNode {
    const failure = this.state.failure;
    if (!failure) return this.props.children;
    return <WorkbenchCrash failure={failure} onRetry={this.retry} onReload={this.reload} onCopy={this.copy} />;
  }
}

/**
 * The panel the user sees instead of an empty window. It deliberately avoids
 * workbench state: whatever made the tree throw may still be broken, so this
 * screen only reads its own props.
 */
export function WorkbenchCrash(props: {
  failure: Failure;
  onRetry: () => void;
  onReload: () => void;
  onCopy: () => void;
}): React.ReactElement {
  const { failure } = props;
  return (
    <div className="workbench-crash" role="alert" data-workbench="crashed">
      <div className="workbench-crash-card">
        <h1>界面渲染出错</h1>
        <p>
          工作台的一个面板抛出了异常，整棵界面已停下。会话与文件都没有改动，
          重新渲染或重新加载就能继续；这份错误也已写入桌面日志。
        </p>
        <pre className="workbench-crash-text">{failure.text}</pre>
        {failure.stack && <details>
          <summary>组件调用栈</summary>
          <pre className="workbench-crash-text">{failure.stack}</pre>
        </details>}
        <div className="workbench-crash-actions">
          <button type="button" className="primary" onClick={props.onRetry}>重试渲染</button>
          <button type="button" onClick={props.onReload}>重新加载</button>
          <button type="button" onClick={props.onCopy}>复制错误</button>
        </div>
      </div>
    </div>
  );
}
