import { expect, it } from "vitest";
import { jobFromFrame } from "./desktop-jobs";
import type { MeshJob } from "./types";

const record: MeshJob = {
  id: "job-1", source: "here", target: "here", kind: "task", project_id: "p", workspace: "/w",
  instruction: "看下构建", title: "看下构建", status: "working", progress: 0, logs: [], result: "",
  error: "", created_at: 1, updated_at: 2, done_at: null, log_offset: 0,
};

it("unwraps the mesh event the SSE `job` frame actually carries", () => {
  // The frame is `{ type: "job", job }`, the same shape the chat frame uses.
  expect(jobFromFrame({ type: "job", job: record })).toEqual(record);
  // A bare record still works: peers and older frames send exactly that.
  expect(jobFromFrame(record)).toEqual(record);
});

it("refuses a frame without a job id instead of storing a wrapper as the job", () => {
  // This is what blanked the workbench: `{...next}` became the selected job, and
  // the task panel crashed on `logs.slice(-30)`.
  expect(jobFromFrame({ type: "job" })).toBeUndefined();
  expect(jobFromFrame({ type: "job", job: { id: "" } })).toBeUndefined();
  expect(jobFromFrame({ type: "job", job: { logs: [] } })).toBeUndefined();
  expect(jobFromFrame(undefined)).toBeUndefined();
  expect(jobFromFrame("job")).toBeUndefined();
  expect(jobFromFrame(42)).toBeUndefined();
});
