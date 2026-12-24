import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (file: string) => readFileSync(`src/${file}`, 'utf8');

// Unlayered `button { padding: 0; background: none }` beats every Sonido button and tab, whatever its class.
it('keeps the element reset below Sonido in the cascade', () => {
  const main = read('main.tsx');
  expect(main.indexOf("'./reset.css'")).toBeGreaterThan(-1);
  expect(main.indexOf("'./reset.css'")).toBeLessThan(main.indexOf('@juninmd/sonido/styles.css'));
  expect(read('reset.css')).toMatch(/@layer reset \{/);
  expect(read('styles.css')).not.toMatch(/^(input|button|textarea)\b[^{]*\{/m);
});
