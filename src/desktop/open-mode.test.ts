import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const { OPEN_MODE_BUTTONS, openModeFromResponse } = createRequire(import.meta.url)("../../apps/desktop/open-mode.cjs");

/**
 * Every desktop way of choosing a folder for a window that already shows a
 * project asks one question, and the answers must mean the same everywhere.
 * The composer's 工作区 dropdown once skipped the question and picked a mode by
 * itself (replace this window, or focus another window that already had the
 * folder), so the same click could land in two different windows.
 */
describe("desktop 打开项目 mode", () => {
  it("offers the new window first, so Enter keeps the running project", () => {
    expect(OPEN_MODE_BUTTONS).toEqual(["新窗口打开", "在当前窗口打开", "取消"]);
  });

  it("maps the dialog response to the mode the callers act on", () => {
    expect(openModeFromResponse(0)).toBe("window");
    expect(openModeFromResponse(1)).toBe("switch");
    expect(openModeFromResponse(2)).toBe("cancel");
  });

  it("treats a closed dialog as cancel instead of replacing the project", () => {
    expect(openModeFromResponse(-1)).toBe("cancel");
    expect(openModeFromResponse(undefined)).toBe("cancel");
  });
});
