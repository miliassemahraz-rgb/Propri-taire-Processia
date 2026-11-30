import { readFile } from 'node:fs/promises';

const source = await readFile('src/index.js', 'utf8');
if (source.includes('debugger')) {
  console.error('lint : instruction debugger interdite');
  process.exit(1);
}
console.log('lint ok');
