const { readFileSync, renameSync, statSync, writeFileSync } = require('node:fs');
const { isAbsolute } = require('node:path');
const limit = 20;
const touch = (list, value) => [value, ...list.filter(item => item !== value)].slice(0, limit);

function createRecent(path) {
  let folders = [];
  let files = new Map();
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (Array.isArray(saved.folders)) folders = saved.folders.filter(value => typeof value === 'string' && isAbsolute(value)).slice(0, limit);
    if (Array.isArray(saved.files)) files = new Map(saved.files.filter(row => Array.isArray(row) && typeof row[0] === 'string' && Array.isArray(row[1]))
      .slice(0, limit).map(([root, paths]) => [root, paths.filter(value => typeof value === 'string').slice(0, limit)]));
  } catch { /* An absent or corrupt history should not affect startup. */ }

  function save() {
    try {
      writeFileSync(`${path}.tmp`, JSON.stringify({ folders, files: [...files] }), { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    } catch { /* Recording history must not prevent opening or saving. */ }
  }

  return {
    rememberFolder(root) {
      if (folders[0] === root) return;
      folders = touch(folders, root);
      save();
    },
    rememberFile(root, file) {
      const previous = files.get(root) ?? [];
      if (files.keys().next().value === root && previous[0] === file) return;
      files.delete(root);
      files = new Map([[root, touch(previous, file)], ...[...files].slice(0, limit - 1)]);
      save();
    },
    list(root, isFile) {
      return { folders: folders.filter(value => {
        try { return statSync(value).isDirectory(); } catch { return false; }
      }), files: (files.get(root) ?? []).filter(isFile) };
    },
  };
}

module.exports = { createRecent };
