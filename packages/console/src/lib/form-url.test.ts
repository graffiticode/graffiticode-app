// I4: every console preview opens through the console's attesting relay, so
// its loads and recompiles are attested (core lib/attested-view.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTESTED_VIEW_FORM_PATH as CORE_FORM_PATH } from '@graffiticode-app/core/lib/attested-view';
import { ATTESTED_VIEW_FORM_PATH, formViewUrl } from './form-url';

test('a view through a connection opens on the console relay, same origin, never the api', () => {
  const url = formViewUrl({ accessToken: 'user-token', lang: '0176', id: 'task-1', origin: 'https://console.example.test', connectionId: 'conn-1' });
  assert.ok(url.startsWith('/api/view/form?'), url);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(url.split('?')[1])), {
    lang: '0176', id: 'task-1', access_token: 'user-token', origin: 'https://console.example.test', connection: 'conn-1',
  });
});

test('a view without a connection opens on the console relay too (its recompiles are attested)', () => {
  const url = formViewUrl({ accessToken: 'user-token', lang: '0176', id: 'task-2', origin: 'https://console.example.test' });
  assert.equal(url, `/api/view/form?lang=0176&id=task-2&access_token=user-token&origin=${encodeURIComponent('https://console.example.test')}`);
});

test('no task, no url', () => {
  assert.equal(formViewUrl({ lang: '0180', id: '', connectionId: 'conn-1' }), '');
});

test("the browser's relay path is core's, and the console's route", () => {
  assert.equal(ATTESTED_VIEW_FORM_PATH, CORE_FORM_PATH);
  assert.equal(ATTESTED_VIEW_FORM_PATH, '/api/view/form'); // pages/api/view/form.ts
});
