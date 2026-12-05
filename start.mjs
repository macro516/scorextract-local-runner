import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { prepareTools } from './launcher/youtube-tools.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const configDir = process.env.SCOREXTRACT_CONFIG_DIR || root;
try {
  const configText = await readFile(resolve(configDir, 'scorextract.config.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return readFile(resolve(root, 'score-scope.config.json'), 'utf8');
  });
  const config = JSON.parse(configText);
  const launch = process.argv[2] === '--launch';
  const port = !launch && process.argv[2] ? Number(process.argv[2]) : config.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('port must be an integer from 1 to 65535.');
  if (typeof config.prepareYoutubeTools !== 'boolean') throw Error('prepareYoutubeTools must be true or false.');
  if (typeof config.downloadsDir !== 'string' || !config.downloadsDir.trim()) throw Error('Enter a downloadsDir path.');
  process.env.SCORE_SCOPE_DOWNLOADS = resolve(configDir, config.downloadsDir);
  process.env.SCOREXTRACT_API_ONLY = String(launch);
  process.env.SCORE_SCOPE_OPEN = "false";
  if (launch) {
    process.env.SCOREXTRACT_LAUNCH_DIR = configDir;
    process.env.SCOREXTRACT_OPEN_EDITOR = process.env.SCOREXTRACT_CONFIG_DIR ? "false" : "true";
  }
  process.argv[2] = String(port);
  if (launch) delete process.env.SCOREXTRACT_YTDLP_PATH;
  if (launch && config.prepareYoutubeTools) {
    try {
      if (Number(process.versions.node.split('.')[0]) < 22) throw Error('Node.js 22 or later is required.');
      process.env.SCOREXTRACT_YTDLP_PATH = await prepareTools();
    } catch (error) {
      console.warn('Could not prepare the YouTube tools. The launcher will retry next time. You can still open local files.', error.message);
    }
  }
  process.chdir(resolve(root, 'score-track-viewer'));
  await import('./score-track-viewer/tools/server.mjs');
} catch (error) {
  console.error('ScoreXtract could not start:', error.message);
  process.exitCode = 1;
}
