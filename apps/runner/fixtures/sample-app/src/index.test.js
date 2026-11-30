import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hello } from './index.js';

test('hello salue par le nom', () => {
  assert.equal(hello(' Ada '), 'Bonjour, Ada');
});

test('hello ne modifie pas un nom propre', () => {
  assert.equal(hello('Zoé'), 'Bonjour, Zoé');
});
