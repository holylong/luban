const { homedir } = require('node:os');
const { basename, dirname, isAbsolute, relative, sep } = require('node:path');

// 最近打开的子菜单以前直接拿整条路径当标题，菜单宽度又固定，于是每一行都在
// 同一个目录处被省略号截断——列表看上去就是同一行重复。现在标题只放名字，
// 目录退成后面的浅色提示，名字永远不会被截掉。

function shortenHome(path) {
  const home = homedir();
  if (!home || !path) return path;
  if (path === home) return '~';
  return path.startsWith(home.endsWith(sep) ? home : `${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

const shown = path => path.split(sep).join('/');

function recentEntry(path, root, kind) {
  const label = basename(path) || path;
  if (kind === 'folder') return { label, detail: shortenHome(dirname(path)) };
  const inside = root ? relative(root, path) : '';
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) return { label, detail: shortenHome(dirname(path)) };
  const folder = dirname(inside);
  return { label, detail: folder === '.' ? '' : shown(folder) };
}

module.exports = { recentEntry, shortenHome };
