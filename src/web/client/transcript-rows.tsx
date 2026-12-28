import React, { createContext, useContext, useLayoutEffect, useRef, useState } from "react";

/** Only the desktop combines saved history and a full live replay in one pane.
 * Keep navigation/restart working on the complete data, not on a sliced array. */
export const DesktopTurn = createContext<string | undefined>(undefined);
export const TRANSCRIPT_BATCH = 32;

export function TranscriptRows<T>({ items, render, turnKey, label }: {
  items: T[];
  render: (item: T) => React.ReactNode;
  turnKey?: (item: T) => string | undefined;
  label: string;
}): React.ReactElement {
  const turn = useContext(DesktopTurn);
  const [expandedFrom, setExpandedFrom] = useState<number>();
  const restore = useRef<(() => void) | undefined>(undefined);
  const tail = Math.max(0, items.length - TRANSCRIPT_BATCH);
  const start = turn === undefined ? 0 : Math.min(expandedFrom ?? tail, tail);
  const target = start && turn && turnKey ? items.findIndex(item => turnKey(item) === turn) : -1;
  const first = target >= 0 && target < start ? target : start;
  useLayoutEffect(() => {
    if (first < start) setExpandedFrom(first);
    restore.current?.();
    restore.current = undefined;
  }, [first, start]);
  const more = (event: React.MouseEvent<HTMLButtonElement>): void => {
    const thread = event.currentTarget.closest(".thread");
    if (thread) {
      const top = thread.scrollTop, height = thread.scrollHeight;
      restore.current = () => { thread.scrollTop = top + thread.scrollHeight - height; };
    }
    setExpandedFrom(Math.max(0, first - TRANSCRIPT_BATCH));
  };
  return <>
    {first > 0 && <button type="button" className="desktop-earlier" onClick={more}>查看更早的{label}（还有 {first} 条）</button>}
    {items.slice(first).map(render)}
  </>;
}
