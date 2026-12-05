import { describe, expect, it } from "vitest";
import {
  clearResume, DESKTOP_RESUME_KEY, loadResume, MAX_RESUME_PROJECTS, parseResumeMap, readDraft,
  saveResume, serializeResumeMap, writeDraft,
} from "./desktop-resume";

function memory(): Pick<Storage, "getItem" | "setItem" | "removeItem"> & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: key => { data.delete(key); },
  };
}

describe("desktop resume", () => {
  it("remembers the run per workspace and survives a reload", () => {
    const store = memory();
    saveResume("/work/a", { jobId: "job-1", sessionId: "ses-1" }, store);
    saveResume("/work/b", { jobId: "job-2" }, store);
    expect(loadResume("/work/a", store)).toMatchObject({ jobId: "job-1", sessionId: "ses-1" });
    expect(loadResume("/work/b", store)).toMatchObject({ jobId: "job-2" });
    expect(loadResume("/work/c", store)).toBeUndefined();
  });

  it("clears a workspace without touching its neighbours", () => {
    const store = memory();
    saveResume("/work/a", { jobId: "job-1" }, store);
    saveResume("/work/b", { jobId: "job-2" }, store);
    clearResume("/work/a", store);
    expect(loadResume("/work/a", store)).toBeUndefined();
    expect(loadResume("/work/b", store)?.jobId).toBe("job-2");
  });

  it("ignores a corrupted entry instead of throwing", () => {
    const store = memory();
    store.setItem(DESKTOP_RESUME_KEY, "{ not json");
    expect(loadResume("/work/a", store)).toBeUndefined();
    saveResume("/work/a", { jobId: "job-9" }, store);
    expect(loadResume("/work/a", store)?.jobId).toBe("job-9");
    expect(parseResumeMap("null")).toEqual({});
    expect(parseResumeMap('{"p":{"jobId":""}}')).toEqual({});
  });

  it("keeps only the most recent workspaces", () => {
    const map = Object.fromEntries(Array.from({ length: MAX_RESUME_PROJECTS + 5 }, (_, index) => [`/p${index}`, { jobId: `job-${index}`, at: index }]));
    const kept = parseResumeMap(serializeResumeMap(map));
    expect(Object.keys(kept).length).toBe(MAX_RESUME_PROJECTS);
    expect(kept["/p0"]).toBeUndefined();
    expect(kept[`/p${MAX_RESUME_PROJECTS + 4}`]).toBeDefined();
  });

  it("keeps an unsent instruction per workspace", () => {
    const store = memory();
    writeDraft("/work/a", "检查一下 render 函数", store);
    expect(readDraft("/work/a", store)).toBe("检查一下 render 函数");
    expect(readDraft("/work/b", store)).toBe("");
    writeDraft("/work/a", "", store);
    expect(readDraft("/work/a", store)).toBe("");
  });

  it("survives a storage that refuses to write", () => {
    const blocked = {
      getItem: () => null,
      setItem: () => { throw new Error("quota"); },
      removeItem: () => { throw new Error("quota"); },
    };
    expect(() => saveResume("/work/a", { jobId: "job-1" }, blocked)).not.toThrow();
    expect(() => writeDraft("/work/a", "x", blocked)).not.toThrow();
    expect(() => clearResume("/work/a", blocked)).not.toThrow();
  });
});
