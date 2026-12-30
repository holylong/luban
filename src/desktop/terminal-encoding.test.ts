import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const { cmdInput, outputDecoder } = createRequire(import.meta.url)("../../apps/desktop/terminal-encoding.cjs");
const gbk = Buffer.from("d6d0cec4", "hex"); // 中文

function decode(chunks: Buffer[], encoding = "cp936"): string {
  const decoder = outputDecoder(encoding);
  return chunks.map(chunk => decoder.write(chunk)).join("") + decoder.end();
}

describe("desktop Windows shell pipes", () => {
  it("encodes cmd input in the child code page and submits Enter, LF and pasted CRLF exactly once", () => {
    expect(cmdInput("中文\r", "cp936")).toEqual(Buffer.concat([gbk, Buffer.from("\r\n")]));
    expect(cmdInput("a\rb\nc\r\n", "cp936")).toBe("a\r\nb\r\nc\r\n");
    expect(cmdInput("中文🌍\r", "utf8")).toBe("中文🌍\r\n");
  });

  it("keeps UTF-8 and GBK lines distinct, including a final line without a newline", () => {
    const bytes = Buffer.concat([gbk, Buffer.from("\r\n界🌍\n"), gbk, Buffer.from("\r\n中文\n"), gbk]);
    const expected = "中文\r\n界🌍\n中文\r\n中文\n中文";
    for (let i = 1; i < bytes.length; i++) {
      expect(decode([bytes.subarray(0, i), bytes.subarray(i)]), `split ${i}`).toBe(expected);
    }
    expect(decode(Array.from(bytes, byte => Buffer.from([byte])))).toBe(expected);
  });

  it("keeps CP936 filenames whose leading bytes also form valid two-byte UTF-8", () => {
    const path = Buffer.from("c2b7beb65cc4bfc2bc2e7478740d0a", "hex"); // 路径\目录.txt
    const bytes = Buffer.concat([Buffer.from("界🌍\n"), path, Buffer.from("c4bfc2bc", "hex")]);
    const expected = "界🌍\n路径\\目录.txt\r\n目录";
    for (let i = 1; i < bytes.length; i++) {
      expect(decode([bytes.subarray(0, i), bytes.subarray(i)]), `split ${i}`).toBe(expected);
    }
    expect(decode(Array.from(bytes, byte => Buffer.from([byte])))).toBe(expected);
  });

  it("keeps UTF-8 accents, non-Latin words and prompts when using a Chinese shell", () => {
    const text = "café.txt\r\nПривет 世界 🌏\nRésumé";
    const bytes = Buffer.from(text);
    for (let i = 1; i < bytes.length; i++) {
      expect(decode([bytes.subarray(0, i), bytes.subarray(i)]), `split ${i}`).toBe(text);
    }
    expect(decode(Array.from(bytes, byte => Buffer.from([byte])))).toBe(text);
  });

  it("streams prompts immediately, preserves escape sequences and keeps the two pipes independent", () => {
    const stdout = outputDecoder("cp936");
    const stderr = outputDecoder("cp936");
    expect(stdout.write(Buffer.from("C:\\work>"))).toBe("C:\\work>");
    expect(stdout.write(Buffer.from([0xe7, 0x95]))).toBe("");
    expect(stderr.write(gbk.subarray(0, 1))).toBe("");
    expect(stdout.write(Buffer.from([0x8c]))).toBe("界");
    expect(stderr.write(gbk.subarray(1))).toBe("中文");
    expect(stderr.write(Buffer.from("\r\n\x1b[32m完成\x1b[0m"))).toBe("\r\n\x1b[32m完成\x1b[0m");
  });

  it("uses the ordinary UTF-8 stream on other platforms and never guesses from a literal replacement character", () => {
    const bytes = Buffer.from("提示：\ufffd🌍");
    for (const encoding of ["utf8", "cp936"]) {
      expect(decode(Array.from(bytes, byte => Buffer.from([byte])), encoding)).toBe("提示：\ufffd🌍");
    }
  });
});
