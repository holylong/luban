import type { MeshJob, SessionDetail, TimelineItem } from "./types";

/**
 * One question the operator can jump back to and ask again.
 *
 * `index` is the position of that user message in the session the restart runs
 * against, because the server truncates the conversation there (`restart_at`).
 * A live round that has not been written to the session file yet has no such
 * position and is marked `-1`: it can be scrolled to, not restarted from.
 */
export interface TurnEntry {
  key: string;
  index: number;
  text: string;
  /** The round currently streaming: it comes from the timeline, not the file. */
  live?: boolean;
}

const RUNNING = ["queued", "pending", "working"] as const;

/**
 * Every navigable question of one conversation.
 *
 * `sliced` says whether `history` is a prefix of the live session (see
 * historyBeforeRun): only then does the running round have a position at the
 * end of the saved messages. Without it the round is already in the file and
 * appears there, so a second live row would repeat it with no restart point.
 */
export function turnEntries(
  history: SessionDetail | undefined,
  job: MeshJob | undefined,
  timeline: TimelineItem[],
  sliced = false,
): TurnEntry[] {
  const saved = Array.isArray(history?.messages) ? history.messages : [];
  const turns: TurnEntry[] = saved.flatMap((message, index) => message.role === "user" && message.name !== "output-limit"
    ? [{ key: String(index), index, text: message.content }]
    : []);
  if (!job) return turns;
  const liveIndex = sliced ? saved.length : -1;
  for (const item of timeline) {
    if (item.kind !== "user") continue;
    turns.push({
      key: `live-${item.id}`,
      index: item.text === job.instruction ? liveIndex : -1,
      text: item.text,
      live: true,
    });
  }
  return turns;
}

/**
 * What the nav bar acts on.
 *
 * A conversation opens with nothing picked, which used to leave 从这里重问
 * disabled forever until the operator found the ↑/↓ buttons: the click then did
 * nothing at all. The newest restartable question is the sensible default, so
 * the control is live the moment the transcript is on screen.
 */
export function effectiveTurn(turns: TurnEntry[], selectedKey: string | undefined): { turn?: TurnEntry; position: number } {
  const picked = turns.findIndex(turn => turn.key === selectedKey);
  if (picked >= 0) return { turn: turns[picked], position: picked };
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (turns[index]!.index >= 0) return { turn: turns[index], position: index };
  }
  const last = turns.length - 1;
  return last < 0 ? { position: -1 } : { turn: turns[last], position: last };
}

export interface RestartConditions {
  connected: boolean;
  /** A submission is in flight. */
  busy: boolean;
  /** Lines waiting for the current round to settle. */
  queued: number;
  session?: { live?: { running: boolean } };
  job?: { status: string };
  turn?: TurnEntry;
}

export type RestartGate = { ok: true } | { ok: false; reason: string };

/**
 * Why the restart button cannot work right now, in the operator's words.
 *
 * The old control only had a `disabled` attribute, so a blocked restart looked
 * exactly like a broken one: grey text that swallowed every click. Every
 * condition is now named, which lets the button answer the click with the
 * reason instead of doing nothing.
 */
export function restartGate(conditions: RestartConditions): RestartGate {
  if (!conditions.connected) return { ok: false, reason: "本地 Agent 未连接：连上后才能重问" };
  if (!conditions.session) return { ok: false, reason: "先打开一段会话，再选择要重问的问题" };
  if (conditions.session.live?.running) return { ok: false, reason: "这段会话正在终端里执行，结束后才能重问" };
  if (conditions.job && RUNNING.includes(conditions.job.status as typeof RUNNING[number])) {
    return { ok: false, reason: "当前任务还在执行，等它结束后再重问" };
  }
  if (conditions.queued > 0) return { ok: false, reason: `还有 ${conditions.queued} 条排队消息，等本轮结束后再重问` };
  if (conditions.busy) return { ok: false, reason: "正在提交任务，稍等一下再重问" };
  if (!conditions.turn) return { ok: false, reason: "这段会话里还没有可以重问的问题" };
  if (conditions.turn.index < 0) return { ok: false, reason: "这一条还没写进会话，等本轮结束后可以重问" };
  return { ok: true };
}
