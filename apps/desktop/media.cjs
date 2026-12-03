const { createReadStream } = require("node:fs");
const { spawn } = require("node:child_process");
const { Readable } = require("node:stream");

const MEDIA_SCHEME = "luban-media";

function rangeOf(target, request) {
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.get("range") || "").trim());
  let start = 0;
  let end = target.size - 1;
  if (!range) return { start, end, status: 200 };
  if (!range[1] && !range[2]) return undefined;
  start = range[1] ? Number(range[1]) : Math.max(0, target.size - Number(range[2]));
  end = range[1] && range[2] ? Math.min(Number(range[2]), target.size - 1) : target.size - 1;
  if (start > end || start >= target.size) return undefined;
  return { start, end, status: 206 };
}

function compatibleVideo(target, request) {
  if (!target.type.startsWith("video/")) return new Response(null, { status: 415 });
  const headers = { "content-type": "video/webm", "cache-control": "no-store" };
  if (request.method === "HEAD") return new Response(null, { headers });
  const child = spawn("ffmpeg", [
    "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file,pipe",
    "-format_whitelist", "mov,matroska,webm,avi,ogg", "-enable_drefs", "0",
    "-i", target.file, "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", "scale=w='min(1280,iw)':h=-2", "-c:v", "libvpx", "-deadline", "realtime",
    "-cpu-used", "6", "-c:a", "libopus", "-f", "webm", "pipe:1",
  ], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  child.on("error", error => child.stdout.destroy(error));
  child.on("close", code => { if (code && !child.stdout.destroyed) child.stdout.destroy(new Error("视频转换失败")); });
  child.stdout.once("close", () => { if (child.exitCode === null) child.kill(); });
  return new Response(Readable.toWeb(child.stdout), { headers });
}

/** Serve one workspace media file over luban-media://. A Range request answers
 *  206 so <video> can seek instead of buffering the whole file. `?entry=` names
 *  an image inside an archive (a slide deck) instead of a file on disk. */
function mediaResponse(service, request) {
  if (!service) return new Response("工作区未就绪", { status: 503 });
  const url = new URL(request.url);
  let value;
  try { value = decodeURIComponent(url.pathname.replace(/^\/+/, "")); }
  catch { return new Response("Invalid path", { status: 404 }); }
  const entryName = url.searchParams.get("entry");
  if (entryName !== null) {
    let entry;
    try { entry = service.archiveEntry(value, entryName); }
    catch (error) { return new Response(error instanceof Error ? error.message : "无法访问该文件", { status: 404 }); }
    const target = { size: entry.size };
    const slice = rangeOf(target, request);
    if (!slice) return new Response(null, { status: 416, headers: { "content-range": `bytes */${target.size}` } });
    const headers = {
      "content-type": entry.type, "accept-ranges": "bytes", "cache-control": "no-store",
      "content-length": String(Math.max(0, target.size ? slice.end - slice.start + 1 : 0)),
    };
    if (slice.status === 206) headers["content-range"] = `bytes ${slice.start}-${slice.end}/${target.size}`;
    if (request.method === "HEAD" || !target.size) return new Response(null, { status: slice.status, headers });
    return new Response(entry.bytes.subarray(slice.start, slice.end + 1), { status: slice.status, headers });
  }
  let target;
  try { target = service.mediaFile(value); }
  catch (error) { return new Response(error instanceof Error ? error.message : "无法访问该文件", { status: 404 }); }
  if (url.searchParams.get("video") === "compat") return compatibleVideo(target, request);
  const slice = rangeOf(target, request);
  if (!slice) return new Response(null, { status: 416, headers: { "content-range": `bytes */${target.size}` } });
  const headers = { "content-type": target.type, "accept-ranges": "bytes", "cache-control": "no-store" };
  if (slice.status === 206) headers["content-range"] = `bytes ${slice.start}-${slice.end}/${target.size}`;
  headers["content-length"] = String(Math.max(0, target.size ? slice.end - slice.start + 1 : 0));
  if (request.method === "HEAD" || !target.size) return new Response(null, { status: slice.status, headers });
  return new Response(Readable.toWeb(createReadStream(target.file, { start: slice.start, end: slice.end })), { status: slice.status, headers });
}

module.exports = { MEDIA_SCHEME, mediaResponse };
