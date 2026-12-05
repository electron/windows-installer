import { exec } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { extractFile } from '@electron/asar';
import debug from 'debug';
import fs from 'fs-extra';
import lodash from 'lodash';

import type { Metadata, SquirrelWindowsOptions, PersonMetadata } from './options.js';
import { createSignTool, resetSignTool } from './sign.js';
import spawn from './spawn-promise.js';
import { createTempDir } from './temp-utils.js';

export type { SquirrelWindowsOptions } from './options.js';
export type { SquirrelWindowsOptions as Options } from './options.js';

const log = debug('electron-windows-installer:main');

/**
 * A utility function to convert SemVer version strings into NuGet-compatible
 * version strings.
 * @param version A SemVer version string
 * @returns A NuGet-compatible version string
 * @see {@link https://semver.org/ | Semantic Versioning specification}
 * @see {@link https://learn.microsoft.com/en-us/nuget/concepts/package-versioning?tabs=semver20sort | NuGet versioning specification}
 */
export function convertVersion(version: string): string {
  const parts = version.split('+')[0].split('-');
  const mainVersion = parts.shift();

  if (parts.length > 0) {
    return [mainVersion, parts.join('-').replace(/\./g, '')].join('-');
  } else {
    return mainVersion as string;
  }
}

/**
 * Strips characters that NuGet does not allow in the nuspec `<authors>`
 * element. NuGet rejects an `@` character (for example, when the author is an
 * email address) with "The '@' character ... cannot be included in a name",
 * causing the build to fail.
 *
 * @param authors The raw authors value from the package metadata
 * @returns The authors value with disallowed characters removed
 * @see {@link https://github.com/electron/windows-installer/issues/389}
 */
export function sanitizeAuthors(authors: string): string {
  return authors.replace(/@/g, '');
}

/**
 * Asserts that the host architecture is supported. Installer creation
 * requires an x64 or arm64 build machine; the bundled 7-Zip, NuGet, and
 * Squirrel tooling cannot run on 32-bit hosts.
 *
 * @param arch The host architecture, as reported by `process.arch`
 */
export function assertSupportedArch(arch: string = process.arch): void {
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error('32-bit build machines are not supported');
  }
}

function checkIfCommandExists(command: string): Promise<boolean> {
  const checkCommand = os.platform() === 'win32' ? 'where' : 'which';
  return new Promise((resolve) => {
    exec(`${checkCommand} ${command}`, (error) => {
      resolve(error ? false : true);
    });
  });
}

/**
 * This package's main function, which creates a Squirrel.Windows executable
 * installer and optionally code-signs the output.
 *
 * @param options Options for installer generation and signing
 * @see {@link https://github.com/Squirrel/Squirrel.Windows | Squirrel.Windows}
 */
export async function createWindowsInstaller(options: SquirrelWindowsOptions): Promise<void> {
  assertSupportedArch();

  let useMono = false;

  const monoExe = 'mono';
  // On 64-bit hosts prefer `wine64`, but fall back to `wine`, since some
  // distributions only ship the `wine` binary even on x64/arm64.
  let wineExe = ['arm64', 'x64'].includes(process.arch) ? 'wine64' : 'wine';

  if (process.platform !== 'win32') {
    useMono = true;
    let hasWine = await checkIfCommandExists(wineExe);
    if (!hasWine && wineExe !== 'wine') {
      wineExe = 'wine';
      hasWine = await checkIfCommandExists(wineExe);
    }
    const hasMono = await checkIfCommandExists(monoExe);

    if (!hasWine || !hasMono) {
      throw new Error('You must install both Mono and Wine on non-Windows');
    }

    log(`Using Mono: '${monoExe}'`);
    log(`Using Wine: '${wineExe}'`);
  }

  let { appDirectory, outputDirectory, loadingGif } = options;
  outputDirectory = path.resolve(outputDirectory || 'installer');

  const vendorPath = options.vendorDirectory || path.join(import.meta.dirname, '..', 'vendor');
  const vendorUpdate = path.join(vendorPath, 'Squirrel.exe');
  const appUpdate = path.join(appDirectory, 'Squirrel.exe');

  await fs.copy(vendorUpdate, appUpdate);
  if (options.setupIcon && (options.skipUpdateIcon !== true)) {
    let cmd = path.join(vendorPath, 'rcedit.exe');
    const args = [
      appUpdate,
      '--set-icon', options.setupIcon
    ];

    if (useMono) {
      args.unshift(cmd);
      cmd = wineExe;
    }

    await spawn(cmd, args);
  }

  const defaultLoadingGif = path.join(import.meta.dirname, '..', 'resources', 'install-spinner.gif');
  loadingGif = loadingGif ? path.resolve(loadingGif) : defaultLoadingGif;

  const { certificateFile, certificatePassword, remoteReleases, signWithParams, remoteToken, windowsSign } = options;

  const metadata: Metadata = {
    description: '',
    iconUrl: 'https://raw.githubusercontent.com/electron/electron/main/shell/browser/resources/win/electron.ico'
  };

  if (options.usePackageJson !== false) {
    const appResources = path.join(appDirectory, 'resources');
    const asarFile = path.join(appResources, 'app.asar');
    let appMetadata;

    if (await fs.pathExists(asarFile)) {
      appMetadata = JSON.parse(extractFile(asarFile, 'package.json').toString());
    } else {
      appMetadata = await fs.readJson(path.join(appResources, 'app', 'package.json'));
    }

    Object.assign(metadata, {
      exe: `${appMetadata.name}.exe`,
      title: appMetadata.productName || appMetadata.name
    }, appMetadata);
  }

  Object.assign(metadata, options);

  if (!metadata.authors) {
    if (typeof (metadata.author) === 'string') {
      metadata.authors = metadata.author;
    } else {
      metadata.authors = (metadata.author || ({} as PersonMetadata)).name || '';
    }
  }

  metadata.owners = metadata.owners || metadata.authors;
  metadata.version = convertVersion(metadata.version as string);
  metadata.copyright = metadata.copyright ||
    `Copyright © ${new Date().getFullYear()} ${metadata.authors || metadata.owners}`;
  metadata.additionalFiles = metadata.additionalFiles || [];

  // NuGet does not allow an `@` in the nuspec `<authors>` element, so strip it
  // out. This must happen after `owners` and `copyright` default to `authors`,
  // since those fields are not affected by the same restriction.
  // See https://github.com/electron/windows-installer/issues/389
  metadata.authors = sanitizeAuthors(metadata.authors as string);

  if (await fs.pathExists(path.join(appDirectory, 'swiftshader'))) {
    metadata.additionalFiles.push({ src: 'swiftshader\\**', target: 'lib\\net45\\swiftshader' });
  }

  if (await fs.pathExists(path.join(appDirectory, 'vk_swiftshader_icd.json'))) {
    metadata.additionalFiles.push({ src: 'vk_swiftshader_icd.json', target: 'lib\\net45' });
  }

  const templatePath = options.nuspecTemplate || path.join(import.meta.dirname, '..', 'template.nuspectemplate');
  let templateData = await fs.readFile(templatePath, 'utf8');
  if (path.sep === '/') {
    templateData = templateData.replace(/\\/g, '/');
    for (const f of metadata.additionalFiles) {
      f.src = f.src.replace(/\\/g, '/');
      f.target = f.target.replace(/\\/g, '/');
    }
  }
  const nuspecContent = lodash.template(templateData)(metadata);

  log(`Created NuSpec file:\n${nuspecContent}`);

  const nugetOutput = await createTempDir('si-');
  const targetNuspecPath = path.join(nugetOutput, metadata.name + '.nuspec');

  await fs.writeFile(targetNuspecPath, nuspecContent);

  let cmd = path.join(vendorPath, 'nuget.exe');
  let args = [
    'pack', targetNuspecPath,
    '-BasePath', appDirectory,
    '-OutputDirectory', nugetOutput,
    '-NoDefaultExcludes'
  ];

  if (useMono) {
    args.unshift(cmd);
    cmd = monoExe;
  }

  // Call NuGet to create our package
  log(await spawn(cmd, args));
  const nupkgPath = path.join(nugetOutput, `${metadata.name}.${metadata.version}.nupkg`);

  if (remoteReleases) {
    cmd = path.join(vendorPath, 'SyncReleases.exe');
    args = ['-u', remoteReleases, '-r', outputDirectory];

    if (useMono) {
      args.unshift(cmd);
      cmd = monoExe;
    }

    if (remoteToken) {
      args.push('-t', remoteToken);
    }

    log(await spawn(cmd, args));
  }

  cmd = path.join(vendorPath, 'Squirrel.exe');
  args = [
    '--releasify', nupkgPath,
    '--releaseDir', outputDirectory,
    '--loadingGif', loadingGif
  ];

  if (useMono) {
    args.unshift(path.join(vendorPath, 'Squirrel-Mono.exe'));
    cmd = monoExe;
  }

  // Legacy codesign options
  await resetSignTool();
  if (signWithParams) {
    args.push('--signWithParams');
    if (!signWithParams.includes('/f') && !signWithParams.includes('/p') && certificateFile && certificatePassword) {
      args.push(`${signWithParams} /a /f "${path.resolve(certificateFile)}" /p "${certificatePassword}"`);
    } else {
      args.push(signWithParams);
    }
  } else if (certificateFile && certificatePassword) {
    args.push('--signWithParams');
    args.push(`/a /f "${path.resolve(certificateFile)}" /p "${certificatePassword}"`);
  // @electron/windows-sign options
  } else if (windowsSign) {
    args.push('--signWithParams');
    args.push('windows-sign');
    await createSignTool(options);
  }

  if (options.setupIcon) {
    args.push('--setupIcon');
    args.push(path.resolve(options.setupIcon));
  }

  if (options.noMsi) {
    args.push('--no-msi');
  }

  if (options.noDelta) {
    args.push('--no-delta');
  }

  if (options.frameworkVersion) {
    args.push('--framework-version');
    args.push(options.frameworkVersion);
  }

  try {
    log(await spawn(cmd, args));
  } catch (error) {
    // Put the real signtool.exe back before failing. Otherwise the fake one
    // from createSignTool() stays in vendor/ and a later run without
    // windowsSign would sign through it, with this run's options.
    await resetSignTool().catch((resetError) => log('Failed to restore signtool.exe', resetError));
    throw error;
  }

  if (options.fixUpPaths !== false) {
    log('Fixing up paths');

    if (metadata.productName || options.setupExe) {
      const setupPath = path.join(outputDirectory, options.setupExe || `${metadata.productName}Setup.exe`);
      const unfixedSetupPath = path.join(outputDirectory, 'Setup.exe');
      log(`Renaming ${unfixedSetupPath} => ${setupPath}`);
      await fs.rename(unfixedSetupPath, setupPath);
    }

    if (metadata.productName || options.setupMsi) {
      const msiPath = path.join(outputDirectory, options.setupMsi || `${metadata.productName}Setup.msi`);
      const unfixedMsiPath = path.join(outputDirectory, 'Setup.msi');
      if (await fs.pathExists(unfixedMsiPath)) {
        log(`Renaming ${unfixedMsiPath} => ${msiPath}`);
        await fs.rename(unfixedMsiPath, msiPath);
      }
    }
  }

  await resetSignTool();
}
