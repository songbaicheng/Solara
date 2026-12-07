'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');

test('the frontend is the actual upstream modular Solara 2.x, not the old fork skin', () => {
    const files = ['js/app.js', 'js/core/audio.js', 'js/features/search.js', 'js/visual/aurora.js', 'css/tokens/theme.css', 'css/layout/stage.css', 'css/components/controls.css', 'css/mobile/stage.css'];
    for (const name of files) assert.ok(fs.existsSync(path.join(root, name)), name);
    for (const name of files.filter(name => name.startsWith('css/'))) {
        const original = execFileSync('git', ['show', `deb33dcc22e4b787f86841863aa7bf9061b98805:${name}`], { cwd: root, encoding: 'utf8' });
        const normalizeWhitespace = text => text.split(/\r?\n/).map(line => line.trimEnd()).join('\n').trimEnd();
        assert.equal(normalizeWhitespace(fs.readFileSync(path.join(root, name), 'utf8')), normalizeWhitespace(original), `preserve upstream design: ${name}`);
    }
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    assert.match(html, /type="module"[^>]*src="js\/app.js"/);
    assert.doesNotMatch(html, /nas-workbench\.css/);
});
