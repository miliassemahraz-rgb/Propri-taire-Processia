import { cp, mkdir, writeFile } from 'node:fs/promises';
import { hello } from '../src/index.js';

await mkdir('dist', { recursive: true });
await cp('src/index.js', 'dist/index.js');
await writeFile('dist/build.json', JSON.stringify({ greeting: hello('build') }));
console.log('build ok');
