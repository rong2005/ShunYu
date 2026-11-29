'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Strip unused Chromium locale .pak files to keep Windows package slim,
 * preserving only zh-CN and en-US.
 */
module.exports = async function afterPack(context) {
  const localesDir = path.join(context.appOutDir, 'locales');
  if (!fs.existsSync(localesDir)) return;
  const keep = new Set(['zh-CN.pak', 'en-US.pak']);
  let removed = 0;
  for (const file of fs.readdirSync(localesDir)) {
    if (file.endsWith('.pak') && !keep.has(file)) {
      try {
        fs.unlinkSync(path.join(localesDir, file));
        removed += 1;
      } catch {}
    }
  }
  console.log(`[afterPack] Trimmed ${removed} unused Chromium locale files (kept zh-CN, en-US).`);
};
