import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const source = readFileSync(new URL("./mobile.tsx", import.meta.url), "utf8");
it("retains the task on transient failure and synchronizes detail without SSE", () => {
  expect(source).toContain('loadJob(id).catch(() => undefined); // Offline is not a deleted task.');
  expect(source).not.toContain('events.at(-1)?.seq');
  const sync = source.slice(source.indexOf('const sync = (): void => {'), source.indexOf('// Session detail is not'));
  expect(sync).toContain('loadJob(id)');
  for (const event of ['online', 'pageshow', 'visibilitychange']) expect(sync).toContain(`addEventListener("${event}"`);
});
it("lists the node's model catalog, switches it, and exposes reasoning effort", () => {
  expect(source).toContain("const modelCatalog = node?.models ?? []");
  expect(source).toContain("await api.setModel(id, effort)");
  expect(source).toContain("activeModel?.reasoning_efforts");
  expect(source).toContain("电脑端新增或切换模型后，这里会自动同步");
  expect(source).toContain('aria-label="模型"');
});
it("offers a saved failed job the same resume path as a paused job, without submitting again", () => {
  const resume = source.slice(source.indexOf('const resume = '), source.indexOf('const decide = '));
  expect(source).toContain('(job.status === "paused" || job.status === "failed") && job.session_id');
  expect(resume).toContain('localStorage.setItem(PENDING_KEY');
  expect(resume.indexOf('localStorage.setItem(PENDING_KEY')).toBeLessThan(resume.indexOf('await api.resume'));
  expect(resume).toContain('reply.job_id !== selectedId');
  expect(resume).toContain('await api.resume(selectedId');
  expect(resume).not.toContain('api.submit');
  expect(resume).toContain('navigation.current !== origin');
  expect(resume).toContain('selectJob(selectedId)');
});
it("persists uncertainty before submitting and saves the accepted ID before refreshing", () => {
  const submit = source.slice(source.indexOf('const submit = useCallback'), source.indexOf('const cancel = useCallback'));
  expect(submit.indexOf('localStorage.setItem(PENDING_KEY')).toBeLessThan(submit.indexOf('await api.submit'));
  expect(submit).toContain('if (!reply.job_id)');
  expect(submit).toContain('selectJob(reply.job_id)');
  expect(submit.indexOf('localStorage.setItem(JOB_KEY')).toBeLessThan(submit.indexOf('localStorage.removeItem(PENDING_KEY)'));
  expect(submit).not.toContain('await refresh()');
  expect(submit).toContain('submittingRef.current || localStorage.getItem(PENDING_KEY)');
  expect(source).toContain('useState(() => localStorage.getItem(DRAFT_KEY)');
  expect(source).toContain('busy || submissionPending ||');
});
