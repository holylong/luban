import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { QuestionBroker, QuestionRequestView } from "../web/question.js";
import { answerSharedQuestion, sharedQuestions } from "../web/question-bridge.js";

/** The job's broker, not a second terminal waiter, owns the answer. A TUI may
 * have the broker itself (--remote) or no job runtime at all (daemon). */
export function useJobQuestions(home: string, workspace: string, broker: QuestionBroker | undefined,
  idle: boolean, notice: (message: string) => void) {
  const [pending, setPending] = useState<QuestionRequestView[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);
  const [selected, select] = useState<string>();
  const sending = useRef(new Set<string>());
  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    if (!broker) return;
    let stopped = false, reading = false, again = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      if (stopped) return;
      if (reading) { again = true; return; }
      clearTimeout(timer);
      reading = true;
      try {
        const next = await sharedQuestions(home, broker.pending(), workspace);
        if (stopped || again) return;
        // Preserve a partially typed answer when another job opens or closes.
        setPending(prev => prev.length === next.length && prev.every((q, i) => q.id === next[i]!.id)
          ? prev : next.map(q => prev.find(old => old.id === q.id) ?? q));
        setHidden(prev => prev.every(id => next.some(q => q.id === id)) ? prev : prev.filter(id => next.some(q => q.id === id)));
      } catch { /* Keep the last good list on a transient read failure. */ }
      finally {
        reading = false;
        if (!stopped) timer = setTimeout(read, again ? 0 : 1000);
        again = false;
      }
    };
    refresh.current = read;
    void read();
    return () => { stopped = true; clearTimeout(timer); };
  }, [home, workspace, broker]);

  // Don't steal a local prompt, approval or a half-written instruction. Esc
  // only hides this copy; the phone can still answer, and /questions reopens it.
  const current = pending.find(q => q.id === selected);
  useEffect(() => {
    if (!current && idle) select(pending.find(q => !hidden.includes(q.id))?.id);
  }, [current, idle, pending, hidden]);
  const open = (number = 1) => {
    if (!pending.length) { notice("当前工作区没有待回答的手机/网页提问"); return; }
    const item = pending[number - 1];
    if (!item) { notice(`用法：/questions [序号] · 1–${pending.length}，从最早的提问开始`); return; }
    select(item.id);
  };
  const answer = useCallback(async (id: string, value: string) => {
    if (!value.trim() || sending.current.has(id)) return;
    if (value.trim().length > 2000) { notice("回答最多 2000 个字符"); return; }
    sending.current.add(id);
    try {
      const ok = broker?.answer(id, value.trim()) || await answerSharedQuestion(home, id, value.trim(), workspace);
      setPending(prev => prev.filter(q => q.id !== id));
      notice(ok ? "回答已送达手机/网页任务" : "提问已回答或已结束");
    } catch { notice("无法确认任务是否收到回答，请核对后重试"); }
    finally { sending.current.delete(id); refresh.current(); }
  }, [broker, home, workspace, notice]);
  const request = useMemo(() => current && ({
    question: current, jobId: current.job_id,
    resolve: (value: string) => { void answer(current.id, value); },
    reject: () => { setHidden(prev => [...prev, current.id]); select(undefined); },
  }), [current, answer]);
  return { request, count: pending.length, open, waitingFor: (id: string) => pending.some(q => q.session_id === id) };
}
