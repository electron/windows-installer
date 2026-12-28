import fs from 'node:fs';
import path from 'node:path';

export default function (args) {
  console.log(...args);

  fs.appendFileSync(path.join(import.meta.dirname, 'hook.log'), `${JSON.stringify(args)}\n`);
}
