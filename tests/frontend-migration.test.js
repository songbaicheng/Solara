'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '..');

test('the frontend is the actual upstream modular Solara 2.x, not the old fork skin', () => {
    const files = ['js/app.js', 'js/core/audio.js', 'js/features/search.js', 'js/visual/aurora.js', 'css/tokens/theme.css', 'css/layout/stage.css', 'css/components/controls.css', 'css/mobile/stage.css'];
    for (const name of files) assert.ok(fs.existsSync(path.join(root, name)), name);
    // Hashes of the normalized stylesheets from akudamatata/Solara at deb33dcc.
    const upstreamStyles = {
        'css/tokens/theme.css': 'a11f27557f3fede9ff2fa2e78350cbd3ba8bce1a33bd10af759a26b14aebe732',
        'css/layout/stage.css': '7059413dab0853bab5ec90cd7be7284aca46cfa24fa63499f71f06e6057021b2',
        'css/components/controls.css': '59e0fc83972329b817d836b79cf87f2f301d8b67ea7c302a53f967badb0f26a4',
        'css/mobile/stage.css': '2854cb864cd8f9bfcc08f4762c85b2a939300c7ad484ec6ca20416d3198da6c6',
    };
    for (const [name, expected] of Object.entries(upstreamStyles)) {
        const css = fs.readFileSync(path.join(root, name), 'utf8');
        const normalized = css.split(/\r?\n/).map(line => line.trimEnd()).join('\n').trimEnd();
        assert.equal(createHash('sha256').update(normalized).digest('hex'), expected, `preserve upstream design: ${name}`);
    }
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    assert.match(html, /type="module"[^>]*src="js\/app.js"/);
    assert.doesNotMatch(html, /nas-workbench\.css/);
});
