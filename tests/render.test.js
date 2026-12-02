import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// ui.js loads Firebase from the web, so it cannot run under node; these check the page-drawing rules in its source.
const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
const render = ui.slice(ui.indexOf('function render()'), ui.indexOf('/** Signed in with an emailed temporary password'));

test('"Loading" and "not set up" mark the tab layout as gone, so it is redrawn before it is filled', () => {
  assert.match(render, /if \(!r\.ready\) \{ main\.textContent = 'Loading…'; main\.dataset\.tab = ''; return; \}/);
  assert.match(render, /main\.innerHTML = '<p>The draft has not been set up yet[^;]*; main\.dataset\.tab = '';/);
  assert.match(render, /if \(ui\.built !== ui\.tab \|\| main\.dataset\.tab !== ui\.tab\) \{ main\.innerHTML = skeleton\(ui\.tab\); main\.dataset\.tab = ui\.tab;/);
  // nothing else in render() writes into #main
  assert.equal((render.match(/main\.(innerHTML|textContent) =/g) || []).length, 3);
});

test('click and typing handlers are attached to the page once, however often the frame is rebuilt', () => {
  assert.match(render, /if \(!ui\.shellHooks\) \{\s*ui\.shellHooks = true;\s*shell\.addEventListener\('click', onClick\);/);
  assert.equal((ui.match(/addEventListener\('click', onClick\)/g) || []).length, 1);
});
