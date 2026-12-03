import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { queueSummary } from '../public/js/lib/queue.js';

const players = {
  p1: { id: 'p1', name: 'One', ownerTeam: '' },
  p2: { id: 'p2', name: 'Two', ownerTeam: 'SCA', drafted: 3 },   // drafted by someone
  p3: { id: 'p3', name: 'Three', ownerTeam: '', removed: true },  // commissioner removed him
  p4: { id: 'p4', name: 'Four', ownerTeam: '' },
};

test('an owner who never saved a list', () => {
  assert.deepEqual(queueSummary(undefined, players), { saved: false, autoDraft: false, total: 0, usable: 0 });
});

test('counts every entry and the ones auto-draft could still use', () => {
  const s = queueSummary({ items: ['p1', 'p2', 'p3', 'p4', 'gone-id'], autoDraft: true }, players);
  assert.deepEqual(s, { saved: true, autoDraft: true, total: 5, usable: 2 });
});

test('auto-draft off, and an empty list', () => {
  assert.deepEqual(queueSummary({ items: ['p1'], autoDraft: false }, players), { saved: true, autoDraft: false, total: 1, usable: 1 });
  assert.deepEqual(queueSummary({ items: [], autoDraft: true }, players), { saved: true, autoDraft: true, total: 0, usable: 0 });
});

test('the Owners screen shows the column and the summary line', () => {
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.ok(ui.includes('<th scope="col">Auto-draft / list</th>'));
  assert.ok(ui.includes('<td>${listText(o.email)}</td>'));
  assert.ok(ui.includes('return `${summary}<table>'));
  assert.ok(ui.includes('<td colspan="5"><button data-act="ownsave">Save</button>'), 'edit row spans the extra column');
  assert.ok(ui.includes('<tr><td colspan="9">No owners imported yet.</td></tr>'));
});
