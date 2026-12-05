import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

function available(executable, ...args) {
  return spawnSync(executable, args, { stdio: 'ignore', timeout: 20000, windowsHide: true }).status === 0;
}

async function matchesChecksum(file, expected) {
  try {
    const hash = createHash('sha256');
    for await (const data of createReadStream(file)) hash.update(data);
    return hash.digest('hex') === expected;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function install(asset, name, target, flag) {
  const temp = await mkdtemp(join(dirname(target), 'install-'));
  const archive = join(temp, 'download');
  const binary = join(temp, name);
  try {
    console.log(name + ' download in progress…');
    const response = await fetch(asset.url, { signal: AbortSignal.timeout(300000) });
    if (!response.ok) throw Error('HTTP ' + response.status);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(archive));
    if (!await matchesChecksum(archive, asset.sha256)) throw Error(name + ' checksum mismatch');
    if (asset.url.endsWith('.gz')) {
      await pipeline(createReadStream(archive), createGunzip(), createWriteStream(binary));
    } else {
      await rename(archive, binary);
    }
    await chmod(binary, 0o755);
    const args = name.startsWith('yt-dlp') ? ['--ignore-config', flag] : [flag];
    if (!available(binary, ...args)) throw Error(name + ' failed to run');
    try { await rename(binary, target); }
    catch (err) {
      // Another instance may have completed the same installation first.
      const valid = asset.url.endsWith('.gz')
        ? available(target, flag)
        : await matchesChecksum(target, asset.sha256);
      if (!valid) throw err;
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function prepareTools() {
  const win = process.platform === 'win32';
  const platform = process.platform;
  const arch = process.arch;
  const yt = win ? (arch === 'arm64' ? 'yt-dlp_arm64.exe' : 'yt-dlp.exe')
    : platform === 'darwin' ? 'yt-dlp_macos' : arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
  const ff = 'ffmpeg-' + platform + '-' + (win && arch === 'arm64' ? 'x64' : arch) + '.gz';
  const assets = JSON.parse(await readFile(new URL('./assets.json', import.meta.url)));
  const base = resolve((win ? process.env.LOCALAPPDATA : process.env.XDG_DATA_HOME) || join(homedir(), win ? 'AppData/Local' : '.local/share'));
  const ytAsset = assets[yt];
  if (!ytAsset || !['arm64','x64'].includes(arch)) throw Error('Unsupported platform: ' + platform + '/' + arch);
  const version = new URL(ytAsset.url).pathname.split('/').at(-2);
  if (!/^\d{4}\.\d{2}\.\d{2}$/.test(version)) throw Error('Invalid yt-dlp release version');
  const dir = join(base, 'score-scope', 'tools', `yt${version}-ff6.1.1`, platform + '-' + arch);
  const ytName = win ? 'yt-dlp.exe' : 'yt-dlp';
  const ytPath = join(dir, ytName);
  await mkdir(dir, { recursive: true });
  // A working yt-dlp on PATH is not necessarily the version in this release.
  if (!await matchesChecksum(ytPath, ytAsset.sha256)) await install(ytAsset, ytName, ytPath, '--version');
  const actual = spawnSync(ytPath, ['--ignore-config', '--version'], {
    encoding: 'utf8', timeout: 20000, windowsHide: true,
  });
  if (actual.status !== 0 || actual.stdout.trim() !== version) throw Error('Could not run verified yt-dlp ' + version);
  process.env.PATH = [dirname(process.execPath), dir, process.env.PATH].join(delimiter);
  const ffName = win ? 'ffmpeg.exe' : 'ffmpeg';
  if (!available(ffName, '-version')) {
    if (!assets[ff]) throw Error('Unsupported FFmpeg platform: ' + platform + '/' + arch);
    await install(assets[ff], ffName, join(dir, ffName), '-version');
  }
  console.log(`ScoreXtract: yt-dlp ${version} ready at ${ytPath}`);
  return ytPath;
}
