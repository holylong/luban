import React, { useState } from "react";
import { mediaSource, type MediaKind } from "./desktop-media";
import { OpenExternalButton } from "./desktop-open-external";

function VideoPreview({ source, path }: { source: string; path: string }): React.ReactElement {
  const [compatible, setCompatible] = useState(false);
  const [failed, setFailed] = useState(false);
  const url = new URL(source);
  if (compatible) url.searchParams.set("video", "compat");
  const fallback = (): void => {
    if (compatible) setFailed(true);
    else setCompatible(true);
  };
  return <>
    <video key={String(compatible)} src={url.href} controls playsInline preload="metadata"
      aria-label={`播放 ${path}`} onError={fallback} onLoadedMetadata={event => {
        if (!event.currentTarget.videoWidth) fallback();
      }} />
    <div className="desktop-video-options">
      {failed ? <span role="status">兼容播放失败。请确认 FFmpeg 已安装，或使用外部播放器。</span>
        : compatible ? <span>兼容播放 · 实时转换</span>
          : <button type="button" onClick={fallback}>无画面？使用兼容播放</button>}
    </div>
  </>;
}

/** Read-only playback for audio/video, a lightbox for images, and Chromium's
 * PDF viewer for documents. These files are binary, so the text editor refuses
 * them; the workspace protocol streams them. */
export function DesktopMediaView({ path, kind, onClose }: {
  path: string;
  kind: MediaKind;
  onClose?(): void;
}): React.ReactElement {
  const source = mediaSource(path);
  const label = kind === "video" ? "视频播放" : kind === "audio" ? "音频播放" : kind === "pdf" ? "PDF 预览" : "图片预览";
  return <div className="desktop-media">
    <div className={`desktop-media-stage${kind === "pdf" ? " desktop-media-pdf" : kind === "video" ? " desktop-media-video" : ""}`}>
      {kind === "video" ? <VideoPreview key={source} source={source} path={path} />
        : kind === "audio" ? <audio src={source} controls preload="metadata" aria-label={`播放 ${path}`} />
          : kind === "pdf" ? <embed src={source} type="application/pdf" aria-label={`预览 ${path}`} />
            : <img src={source} alt={path} />}
    </div>
    <div className="desktop-media-hint">
      <span>{`${path} · ${label} · 只读，不参与编辑`}</span>
      <OpenExternalButton path={path} />
      {onClose && <button onClick={onClose}>关闭预览</button>}
    </div>
  </div>;
}
