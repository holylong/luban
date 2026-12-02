const { execFile } = require('node:child_process');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, extname, join, win32 } = require('node:path');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');
const { decodeEntities } = require('./xml.cjs');

const formats = new Map([['pdf', 'PDF'], ['doc', 'Word 97–2003'], ['docx', 'Word'], ['html', 'HTML']]);
const maxBytes = 24 * 1024 * 1024;
const tags = new Set('div h1 h2 h3 h4 h5 h6 p ul ol li a img span code strong del em pre hr blockquote table thead tbody tr th td br'.split(' '));
const escape = value => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const raster = /^data:image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/]+={0,2}$/i;

// Rebuild only the markup emitted by the preview. In particular, never pass
// renderer-supplied styles, event handlers or local/external image URLs to Writer.
function safeMarkup(html) {
  return html.replace(/<\/?[a-z][a-z0-9]*(?:"[^"]*"|'[^']*'|[^'"<>])*?>|</gi, token => {
    if (token === '<') return '&lt;';
    const [, close, name] = /^<(\/?)([a-z][a-z0-9]*)/i.exec(token);
    const tag = name.toLowerCase();
    if (!tags.has(tag)) return '';
    if (close) return `</${tag}>`;
    const attrs = new Map();
    for (const match of token.slice(name.length + 1).matchAll(/\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      attrs.set(match[1].toLowerCase(), decodeEntities(match[2] ?? match[3] ?? match[4] ?? ''));
    }
    if (tag === 'img') {
      const alt = escape(attrs.get('alt') ?? '');
      const src = attrs.get('src') ?? '';
      return raster.test(src) ? `<img alt="${alt}" src="${src}">` : `<span>${alt || '[图片未嵌入]'}</span>`;
    }
    const href = attrs.get('href') ?? '';
    if (tag === 'a' && /^https?:\/\//i.test(href) && !/[\s\x00-\x1f\x7f]/.test(href)) return `<a href="${escape(href)}">`;
    return `<${tag}>`;
  });
}

function documentHtml(title, body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escape(title)}</title><style>
body{max-width:860px;margin:32px auto;padding:0 20px;color:#20242a;background:#fff;font:15px/1.65 system-ui,sans-serif;overflow-wrap:anywhere}
@media print{body{margin:0;padding:0} h1,h2,h3,h4,h5,h6{break-after:avoid} tr,img{break-inside:avoid}}
h1,h2{border-bottom:1px solid #ddd} a{color:#1558a5} img{max-width:100%;max-height:630px;object-fit:contain}
pre,code{font-family:monospace;background:#f3f4f6} pre{white-space:pre-wrap;padding:12px} blockquote{border-left:3px solid #bbb;margin-left:0;padding-left:12px}
table{border-collapse:collapse} th,td{border:1px solid #bbb;padding:5px 9px} th{background:#f3f4f6}
</style></head><body>${safeMarkup(body)}</body></html>`;
}

async function wordExport(dir, source, format) {
  const candidates = process.platform === 'darwin' ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice', 'soffice']
    : process.platform === 'win32' ? [...new Set([process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean))].map(root => join(root, 'LibreOffice', 'program', 'soffice.com')).concat('soffice.com')
      : ['libreoffice', 'soffice'];
  for (const executable of candidates) {
    try {
      await promisify(execFile)(executable, [`-env:UserInstallation=${pathToFileURL(join(dir, 'profile')).href}`, '--headless', '--convert-to', format === 'doc' ? 'doc:MS Word 97' : 'docx:Office Open XML Text', '--outdir', dir, source], { timeout: 60_000, windowsHide: true });
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new Error('LibreOffice 转换失败，请检查安装后重试。', { cause: error });
    }
    try { return await readFile(join(dir, `export.${format}`)); }
    catch (error) { throw new Error('LibreOffice 没有生成 Word 文件，请确认已安装 LibreOffice Writer（Linux 通常为 libreoffice-writer）。', { cause: error }); }
  }
  throw new Error('导出 DOC/DOCX 需要安装 LibreOffice。安装后请重试，或先导出 PDF/HTML。');
}

async function exportMarkdown({ BrowserWindow, dialog }, owner, input) {
  const { format, html, name } = input ?? {};
  if (!formats.has(format) || typeof html !== 'string' || Buffer.byteLength(html) > maxBytes || typeof name !== 'string' || name.length > 1024) {
    throw new Error('导出参数无效，或文档含图片后超过 24 MB。');
  }
  const stem = win32.basename(name).replace(/\.(?:md|markdown|mdx|mdown|mkd|mdwn)$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '') || 'Markdown';
  const result = await dialog.showSaveDialog(owner, { title: '导出 Markdown', defaultPath: `${stem}.${format}`, filters: [{ name: formats.get(format), extensions: [format] }] });
  if (result.canceled || !result.filePath) return { canceled: true };
  if (extname(result.filePath).toLowerCase() !== `.${format}`) throw new Error(`文件名必须以 .${format} 结尾。`);
  const document = documentHtml(stem, html);
  if (format === 'html') await writeFile(result.filePath, document, 'utf8');
  else {
    const dir = await mkdtemp(join(tmpdir(), 'luban-export-'));
    try {
      const source = join(dir, 'export.html');
      await writeFile(source, document, 'utf8');
      let bytes;
      if (format === 'pdf') {
        const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } });
        try {
          win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
          win.webContents.on('will-navigate', event => event.preventDefault());
          await win.loadFile(source);
          bytes = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true });
        } finally { if (!win.isDestroyed()) win.destroy(); }
      } else bytes = await wordExport(dir, source, format);
      await writeFile(result.filePath, bytes);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  return { canceled: false, name: basename(result.filePath) };
}

module.exports = { documentHtml, exportMarkdown };
