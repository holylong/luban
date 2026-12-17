import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openAiWireMessages } from "./openai.js";
import { AgentRunner } from "./agent.js";
import { imageUploadError, MAX_IMAGE_BYTES, MAX_IMAGES } from "./image-input.js";
import { atToken, completeMention, expandAtMentions } from "./mentions.js";
import { attachImageTools, attachScreenshotsDirectly, isImagePath, mimeOfImagePath, resolveImageParts, withImageUploads } from "./vision.js";
import type { ChatMessage, LubanConfig } from "./types.js";

// 1x1 transparent PNG.
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("vision attachments", () => {
  it("bounds the combined size, count and type of uploaded images", () => {
    const image = { type: "image/png", size: MAX_IMAGE_BYTES / 2 };
    expect(imageUploadError([image, image])).toBeUndefined();
    expect(imageUploadError([image, image, image])).toContain("8 MB");
    expect(imageUploadError(Array(MAX_IMAGES + 1).fill({ ...image, size: 1 }))).toContain("8 张");
    expect(imageUploadError([{ ...image, size: 0 }])).toContain("为空");
    expect(imageUploadError([{ ...image, type: "image/svg+xml" }])).toContain("PNG");
  });

  it("rolls back rejected uploads without falling back to same-named workspace files", async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), "luban-upload-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const bytes = Buffer.from(TINY_PNG_BASE64, "base64");
    const file = new File([bytes], "shot.png", { type: "image/png" });
    await writeFile(join(root, file.name), bytes);
    const images: ChatMessage["images"] = [];
    await expect(withImageUploads(root, root, [file], async uploaded => {
      images.push(...uploaded!);
      expect(await resolveImageParts(root, images, root)).toHaveLength(1);
      throw new Error("task closed");
    })).rejects.toThrow("task closed");
    expect(await resolveImageParts(root, images, root)).toEqual([]);
  });

  it("expands quoted and Unicode workspace paths once, leaving email addresses and escapes alone", async ({ onTestFinished }) => {
    const base = await mkdtemp(join(tmpdir(), "luban-mentions-"));
    onTestFinished(() => rm(base, { recursive: true, force: true }));
    const root = join(base, "workspace");
    await mkdir(root);
    const file = "设计 稿.png";
    const png = Buffer.from(TINY_PNG_BASE64, "base64");
    await writeFile(join(root, file), png);
    await writeFile(join(root, "图.png"), png);
    await writeFile(join(root, "notes.md"), "notes");
    await writeFile(join(root, "example.com"), "email domain");
    await writeFile(join(base, "secret.txt"), "private file");
    if (process.platform !== "win32") await symlink(base, join(root, "outside"));
    expect(atToken("请看 @设")).toBe("设");
    expect(completeMention("请看 @设", file)).toBe('请看 @"设计 稿.png" ');
    const prompt = '请看 @"设计 稿.png" @图.png，@图.png 和 @notes.md user@example.com @outside/secret.txt';
    const expanded = await expandAtMentions(root, prompt);
    expect(expanded.images.map(image => image.path)).toEqual([file, "图.png"]);
    expect(expanded.text).toContain('<attached file="notes.md">');
    expect(expanded.text).not.toContain("email domain");
    expect(expanded.text).not.toContain("private file");
    expect((await expandAtMentions(root, "/goal review @notes.md")).text).toMatch(/^\/goal <attached/u);
    expect((await expandAtMentions(root, prompt, true)).text).toBe(prompt);
  });

  it("attaches each screenshot to the active transcript when a runner is reused", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-vision-reuse-"));
    let calls = 0;
    const runner = new AgentRunner({ workspace: root, home: root, project: "test", model: { name: "test" },
      maxSteps: 3, maxTokens: 1000, permissionMode: "allow" } as LubanConfig, { async complete() {
      calls++;
      return { content: calls % 2 ? "" : "done", usage: { input: 1, output: 1 }, toolCalls: calls % 2 ? [{
        id: `shot-${calls}`, type: "function", function: { name: "computer", arguments: '{"action":"screenshot"}' },
      }] : [] };
    } });
    runner.tools.set("computer", { name: "computer", risk: "execute", description: "", parameters: {},
      async execute() {
        const absolute = join(root, `capture-${calls}.png`);
        await writeFile(absolute, Buffer.from(TINY_PNG_BASE64, "base64"));
        return JSON.stringify({ absolute });
      } });
    try {
      const first: ChatMessage = { role: "user", content: "look" };
      const next: ChatMessage = { role: "user", content: "look again" };
      for (const message of [first, next]) {
        await runner.run([message], "agent", new AbortController().signal, () => {}, async () => "once");
      }
      expect(first.images?.map(image => image.path)).toEqual(["capture-1.png"]);
      expect(next.images?.map(image => image.path)).toEqual(["capture-3.png"]);
    } finally {
      runner.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("detects image paths by extension", () => {
    expect(isImagePath("shot.png")).toBe(true);
    expect(isImagePath("photo.JPG")).toBe(true);
    expect(mimeOfImagePath("a.webp")).toBe("image/webp");
    expect(isImagePath("main.ts")).toBe(false);
  });

  it("inlines workspace images as OpenAI vision parts", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-vision-"));
    await writeFile(join(root, "shot.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
    const wire = await openAiWireMessages([
      { role: "user", content: "what is this", images: [{ path: "shot.png", mime: "image/png" }] },
    ], root);
    const content = (wire[0] as { content: unknown }).content as Array<Record<string, unknown>>;
    expect(content[0]).toMatchObject({ type: "text" });
    expect(content[1]).toMatchObject({ type: "image_url" });
    expect(String((content[1]?.image_url as Record<string, unknown>).url)).toContain("data:image/png;base64,");
  });

  it("skips escapes and oversized files instead of failing the turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-vision-safe-"));
    const parts = await resolveImageParts(root, [
      { path: "../outside.png", mime: "image/png" },
      { path: "missing.png", mime: "image/png" },
    ]);
    expect(parts).toEqual([]);
  });

  it("rejects screenshot warning prefixes before attaching or sending", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-bad-screenshot-"));
    const png = Buffer.from(TINY_PNG_BASE64, "base64");
    await writeFile(join(root, "shot.png"), Buffer.concat([Buffer.from("[Warning] Multiple displays were found\n"), png]));
    const messages: ChatMessage[] = [{ role: "user", content: "look" }];
    const [attach] = attachImageTools(messages, root);
    await expect(attach!.execute({ path: "shot.png" }, new AbortController().signal)).rejects.toThrow("PNG signature is at byte");
    expect(messages[0]?.images).toBeUndefined();
    await expect(openAiWireMessages([{ role: "user", content: "look", images: [{ path: "shot.png", mime: "image/png" }] }], root)).rejects.toThrow("screenshot warnings");
    await writeFile(join(root, "shot.png"), png);
    await expect(attach!.execute({ path: "shot.png" }, new AbortController().signal)).resolves.toContain("attached shot.png");
  });

  it("rejects bytes that do not match the declared MIME", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-wrong-mime-"));
    await writeFile(join(root, "shot.jpg"), Buffer.from(TINY_PNG_BASE64, "base64"));
    await expect(resolveImageParts(root, [{ path: "shot.jpg", mime: "image/jpeg" }])).rejects.toThrow("Invalid image");
  });

  it("lets the model attach images to the current request", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-vision-attach-"));
    await writeFile(join(root, "shot.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
    const messages: ChatMessage[] = [{ role: "user", content: "look at this" }];
    const [attach] = attachImageTools(messages, root);
    const signal = new AbortController().signal;
    await expect(attach!.execute({ path: "shot.png" }, signal)).resolves.toContain("attached shot.png");
    expect(messages[0]?.images).toEqual([{ path: "shot.png", mime: "image/png" }]);
    // Duplicates collapse; non-images and escapes are rejected.
    await attach!.execute({ path: "shot.png" }, signal);
    expect(messages[0]?.images).toHaveLength(1);
    await expect(attach!.execute({ path: "main.ts" }, signal)).rejects.toThrow("supports png");
    await expect(attach!.execute({ path: "../outside.png" }, signal)).rejects.toThrow();
  });

  it("hands a control session its own screenshots without a second call", async () => {
    const root = await mkdtemp(join(tmpdir(), "luban-vision-shot-"));
    await writeFile(join(root, "shot.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
    const messages: ChatMessage[] = [{ role: "user", content: "点一下计算器" }];
    const calls: string[] = [];
    const tools = new Map([["computer", {
      name: "computer", risk: "execute" as const, description: "", parameters: {},
      async execute(args: Record<string, unknown>) {
        calls.push(String(args.action));
        if (args.action === "click") return "点击 (1, 2)";
        return JSON.stringify({ path: "shot.png", absolute: join(root, "shot.png"), bytes: 68 });
      },
    }]]);
    attachScreenshotsDirectly(tools, messages, root);
    const signal = new AbortController().signal;
    const shot = await tools.get("computer")!.execute({ action: "screenshot" }, signal);
    expect(shot).toContain("已经附在本次请求里");
    expect(messages[0]?.images).toEqual([{ path: "shot.png", mime: "image/png" }]);
    // Everything else keeps its plain result: only the capture is special-cased.
    await expect(tools.get("computer")!.execute({ action: "click", x: 1, y: 2 }, signal)).resolves.toBe("点击 (1, 2)");
    expect(calls).toEqual(["screenshot", "click"]);
  });
});
