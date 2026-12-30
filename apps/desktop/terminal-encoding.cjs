const { isUtf8 } = require("node:buffer");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");

// A hidden cmd with redirected handles need not use the launching console's
// code page. Probe a child with the same flags, once, without changing either
// console. Forcing chcp 65001 breaks cmd's multibyte *input* over a pipe.
let cachedEncoding;
function shellEncoding(shell = process.env.ComSpec || "cmd.exe") {
  if (process.platform !== "win32" || !/^cmd(?:\.exe)?$/iu.test(path.basename(shell))) return "utf8";
  if (cachedEncoding) return cachedEncoding;
  const chcp = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "chcp.com");
  const { stdout } = spawnSync(chcp, [], { windowsHide: true, timeout: 1000, encoding: "latin1", stdio: ["ignore", "pipe", "ignore"] });
  const page = stdout?.match(/(\d+)\s*$/u)?.[1];
  const encoding = page && page !== "65001" ? `cp${page}` : "utf8";
  cachedEncoding = encoding !== "utf8" && require("iconv-lite").encodingExists(encoding) ? encoding : "utf8";
  return cachedEncoding;
}

function cmdInput(data, encoding) {
  // Enter from xterm is CR, the file tree sends LF, and pasted commands can
  // already contain CRLF. A redirected cmd waits for LF before executing.
  const line = data.replace(/\r\n?|\n/gu, "\r\n");
  if (encoding === "utf8" || !/[^\x00-\x7f]/u.test(line)) return line;
  const iconv = require("iconv-lite");
  const bytes = iconv.encode(line, encoding);
  // Never silently turn an unrepresentable path character into a '?' wildcard.
  return iconv.decode(bytes, encoding) === line ? bytes : Buffer.from(line);
}

// One decoder per pipe. A single read can contain a GBK cmd prompt, output
// from a UTF-8 tool, and another prompt. Only switch to the local encoding for
// the rest of a line that isn't UTF-8, never for the rest of the session.
function outputDecoder(encoding) {
  if (encoding === "utf8") return new StringDecoder("utf8");
  const iconv = require("iconv-lite");
  let pending;
  let local;
  function utf8(text, complete) {
    if (encoding !== "cp936" || !/[\u0080-\u07ff]/u.test(text)) return text;
    // Some GBK pairs are also legal two-byte UTF-8, e.g. 路 → · and 目录 → Ŀ¼.
    // Look ahead by one character across reads. Keep ordinary UTF-8 words
    // and accents, preferring GBK only for a mixed pair that yields two Han.
    return text.replace(/[\u0080-\u07ff]{1,2}/gu, (pair, offset) => {
      if (pair.length === 1) {
        if (complete || offset + 1 < text.length) return pair;
        const lead = Buffer.from(pair);
        pending = pending ? Buffer.concat([lead, pending]) : lead;
        return "";
      }
      if (/^\p{Letter}+$/u.test(pair)) return pair;
      const chinese = iconv.decode(Buffer.from(pair), encoding);
      return /^\p{Script=Han}+$/u.test(chinese) ? chinese : pair;
    });
  }
  function decode(bytes, complete) {
    if (!local) {
      if (isUtf8(bytes)) return utf8(bytes.toString("utf8"), complete);
      if (!complete) {
        // A trailing partial character isn't evidence of a code page change.
        try {
          const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: true });
          pending = Buffer.from(bytes.subarray(Buffer.byteLength(text)));
          return utf8(text, false);
        } catch { /* Invalid UTF-8 prefix: switch to the shell's code page. */ }
      }
      local = iconv.getDecoder(encoding);
    }
    const text = local.write(bytes);
    if (!complete) return text;
    const tail = local.end();
    local = undefined;
    return text + (tail || "");
  }
  return {
    write(chunk) {
      if (pending) {
        chunk = Buffer.concat([pending, chunk]);
        pending = undefined;
      }
      if (!local && isUtf8(chunk)) return utf8(chunk.toString("utf8"), false);
      let result = "";
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] !== 10 && chunk[i] !== 13) continue;
        result += decode(chunk.subarray(start, i + 1), true);
        start = i + 1;
      }
      if (start < chunk.length) result += decode(chunk.subarray(start), false);
      return result;
    },
    end() {
      const tail = pending;
      pending = undefined;
      return tail ? decode(tail, true) : local?.end() || "";
    },
  };
}

module.exports = { shellEncoding, cmdInput, outputDecoder };
