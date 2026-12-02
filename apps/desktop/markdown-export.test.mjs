import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import exporter from './markdown-export.cjs';
import zip from './zip.cjs';

const { documentHtml, exportMarkdown } = exporter;
const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRfcAAAAASUVORK5CYII=';
const html = `<h1>中文标题</h1><p><strong>draft</strong></p><p><img src="${pixel}" alt="pixel"></p>`;

async function fixture(t, format) {
  const dir = await mkdtemp(join(tmpdir(), 'luban-export-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, `output.${format}`);
  return { filePath, dialog: { showSaveDialog: async (_win, options) => {
    assert.equal(options.defaultPath, `README.${format}`);
    assert.deepEqual(options.filters[0].extensions, [format]);
    return { filePath };
  } } };
}

test('builds standalone HTML with safe links and embedded images only', async t => {
  const { filePath, dialog } = await fixture(t, 'html');
  assert.deepEqual(await exportMarkdown({ dialog }, {}, { format: 'html', name: 'docs/README.md', html }), { canceled: false, name: 'output.html' });
  const text = await readFile(filePath, 'utf8');
  assert.match(text, /<h1>中文标题<\/h1>/);
  assert.ok(text.includes(pixel));
  const hostile = documentHtml('<title>', '<script>alert(1)</script><p onclick="bad()" style="color:red">&lt;b&gt;</p><a href="javascript:bad()">broken</a><a href="https://example.org/?a=1&amp;b=2">ok</a><img src="file:///tmp/test" alt="Missing image">');
  assert.doesNotMatch(hostile, /<script|onclick|javascript:|file:\/\/|color:red/);
  assert.match(hostile, /<title>&lt;title&gt;<\/title>/);
  assert.match(hostile, /<span>Missing image<\/span>/);
  assert.match(hostile, /href="https:\/\/example.org\/\?a=1&amp;b=2"/);
});

test('cancel does not write and unsupported formats are rejected before the dialog', async t => {
  const { filePath } = await fixture(t, 'pdf');
  const dialog = { showSaveDialog: async () => ({ canceled: true, filePath }) };
  assert.deepEqual(await exportMarkdown({ dialog }, {}, { format: 'pdf', name: 'README.md', html }), { canceled: true });
  await assert.rejects(access(filePath), { code: 'ENOENT' });
  await assert.rejects(exportMarkdown({}, {}, { format: 'exe', name: 'README.md', html }), /导出参数无效/);
});

for (const format of ['doc', 'docx']) {
  test(`generates a real ${format.toUpperCase()} with LibreOffice`, { skip: process.env.LUBAN_TEST_LIBREOFFICE !== '1' }, async t => {
    const { filePath, dialog } = await fixture(t, format);
    await exportMarkdown({ dialog }, {}, { format, name: 'README.md', html });
    const data = await readFile(filePath);
    if (format === 'doc') assert.equal(data.subarray(0, 8).toString('hex'), 'd0cf11e0a1b11ae1');
    else {
      const archive = zip.openZip(data);
      assert.match(archive.text('word/document.xml'), /中文标题/);
      assert.match(archive.text('word/_rels/document.xml.rels'), /media\//);
    }
  });
}
