import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';

import type { SignToolOptions } from '@electron/windows-sign';
import fs from 'fs-extra';

import { createWindowsInstaller } from '../src/index.js';
import { createTempDir } from '../src/temp-utils.js';
import { createTempAppDirectory } from './helpers/helpers.js';

const sha256 = async (file: string) => createHash('sha256').update(await fs.readFile(file)).digest('hex');

test('restores the original signtool.exe when signing fails', { skip: process.platform !== 'win32' }, async (t): Promise<void> => {
  // Use a private copy of vendor/, so this test can't race with sign-spec.ts over
  // vendor/signtool.exe and can't leave a fake one in the repo if it's killed.
  // It lives under node_modules/ so the fake signtool's receiver script can still
  // import @electron/windows-sign.
  const cacheDirectory = path.join(import.meta.dirname, '../node_modules/.cache');
  await fs.ensureDir(cacheDirectory);
  const vendorDirectory = await fs.mkdtemp(path.join(cacheDirectory, 'electron-winstaller-vendor-'));
  t.after(() => fs.remove(vendorDirectory));
  await fs.copy(path.join(import.meta.dirname, '../vendor'), vendorDirectory);

  const signToolPath = path.join(vendorDirectory, 'signtool.exe');
  const originalHash = await sha256(signToolPath);
  const outputDirectory = await createTempDir('ei-');
  const appDirectory = await createTempAppDirectory();
  const hookModulePath = path.join(import.meta.dirname, './helpers/windowsSignHookThrows.js');
  const windowsSign: SignToolOptions = { hookModulePath };

  await assert.rejects(createWindowsInstaller({ appDirectory, outputDirectory, vendorDirectory, windowsSign }), /Failed to sign/);

  assert.equal(await sha256(signToolPath), originalHash, 'signtool.exe should be the original again');
  assert.equal(await fs.pathExists(path.join(vendorDirectory, 'signtool-original.exe')), false, 'signtool-original.exe should be removed');
});
