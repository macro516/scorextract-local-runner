// ScoreXtract 로컬 서버.
//
// 정적 서빙은 dev-server.mjs 가 하던 그대로다(ES 모듈이 캐시되면 고친 코드가
// 반영되지 않아 없는 버그를 쫓게 되므로 캐시를 막는다). 거기에 유튜브 다운로드
// API 를 얹는다 — 브라우저만으로는 받을 수 없기 때문이다(스펙 3장). 스트림도
// watch 페이지도 CORS 를 허용하지 않고, 이는 브라우저 보안 모델이라 우회 수단이
// 없다. 그래서 어차피 필요한 이 서버가 yt-dlp 를 대신 실행한다.
//
//   POST /api/download   { url, useCookies } → SSE 스트림
//   GET  /api/downloads                      → 받아 둔 파일 목록
//   GET  /media/<name>                       → 받아 둔 파일 (Range 지원)
//
// 127.0.0.1 에만 바인딩한다 — 이 서버는 로컬 파일을 서빙하고 외부 프로세스를
// 실행하므로 같은 네트워크의 다른 기기에 열려 있어서는 안 된다. 다만 루프백
// 바인딩은 **브라우저발 요청을 막지 못한다**: 사용자가 열어 둔 아무 페이지가
// 여기로 POST 를 보낼 수 있다. 그래서 Host 와 Origin 도 함께 본다(라우팅 앞머리).

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createChromeRetry, lookupChromeRetry, renderChromeRetry } from "./chrome-retry.mjs";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, normalize, resolve } from "node:path";
import {
  isAllowedOrigin, isInside, isLoopbackHost, normalizeYoutubeUrl, youtubeCacheId, matchingDownloadedVideo,
  parseYtdlpProgress, parseYtdlpDestination, pickYtdlpError, safeMediaName,
} from "./server-lib.mjs";

const root = process.cwd();
const siteOrigin = "https://scorextract.pages.dev";
const apiOnly = process.env.SCOREXTRACT_API_ONLY === "true";
const preparedYtDlp = process.env.SCOREXTRACT_YTDLP_PATH;
const ytDlp = apiOnly ? (preparedYtDlp && isAbsolute(preparedYtDlp) ? preparedYtDlp : null) : "yt-dlp";
const runnerVideo = / \[[A-Za-z0-9_-]{11}\]\.(?:mp4|mkv|webm|m4v|mov)$/i;
const downloadsDir = process.env.SCORE_SCOPE_DOWNLOADS || resolve(root, "work/downloads");
const preferredPort = Number(process.argv[2] ?? 4173);
const launchDir = apiOnly ? process.env.SCOREXTRACT_LAUNCH_DIR : null;
const portFile = launchDir ? join(launchDir, "runner-port.txt") : null;
let port = preferredPort;

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

// SSE 로 흘려보내는 한 줄의 상한. yt-dlp 는 줄 단위로 내지만, 개행 없는 출력이
// 계속 오면 줄 버퍼가 끝없이 자란다.
const MAX_LINE = 65536;
// 실패 사유를 찾기 위해 남겨 두는 stderr 줄 수. 사유는 마지막 줄이 아닐 수 있고,
// 그렇다고 전부 쥐고 있을 이유도 없다.
const STDERR_LINES = 200;

// 동시 다운로드는 하나다. 둘을 함께 돌리면 진행률이 섞이고 디스크만 더 쓴다.
// 자리는 요청이 들어온 순간 잡는다 — 본문을 읽는 동안 이벤트 루프가 넘어가므로,
// 프로세스가 뜬 뒤에 검사하면 두 요청이 나란히 통과한다.
let busy = false;
let runningChild = null;

// 받은 파일 하나의 실경로. work/downloads 안의 심볼릭 링크를 그냥 따라가면 루트
// 밖 파일이 서빙된다 — 실경로가 이 폴더 안일 때만 돌려준다. 폴더 자신의 실경로는
// 목록을 도는 동안 바뀌지 않으므로 호출자가 한 번 구해서 넘긴다.
async function resolveInsideDownloads(name, base) {
  if (!base) return null;
  const real = await realpath(join(downloadsDir, name)).catch(() => null);
  if (!real || !isInside(real, base)) return null;
  return real;
}

// 열 수 없는 파일 하나로 프로세스가 죽지 않게 한다. 리스너 없는 스트림 error 는
// Node 에서 uncaught exception 이고 try/catch 로는 잡히지 않는다. 헤더는 파일이
// 실제로 열린 뒤에 보낸다 — 그래야 열지 못한 경우(권한·경합·사라진 파일)에
// 끊어진 연결이 아니라 500 으로 답할 수 있다.
function sendFile(response, path, status, head, options) {
  const stream = createReadStream(path, options);
  stream.once("open", () => {
    response.writeHead(status, head);
    stream.pipe(response);
  });
  stream.on("error", () => {
    if (!response.headersSent) {
      response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }).end("read error");
      return;
    }
    // 이미 보내던 중이면 헤더를 바꿀 수 없다. 소켓만 닫는다.
    response.destroy();
  });
  // 클라이언트가 먼저 끊으면 pipe 는 읽던 쪽을 닫아 주지 않는다 — fd 가 남는다.
  response.on("close", () => stream.destroy());
}

// detached 로 띄운 자식은 제 프로세스 그룹의 우두머리다. 그룹째 끝내야 yt-dlp 가
// 병합에 띄운 ffmpeg 가 남지 않는다 — 남으면 디스크를 계속 쓰고 다음 다운로드와
// 겹친다. 이미 끝난 프로세스에는 아무것도 보내지 않는다.
function killTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try { child.kill("SIGTERM"); } catch { /* 이미 사라졌다 */ }
  }
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

// 상한 초과는 JSON 이 깨진 것과 다른 사고다. 같은 400 으로 답하면 사용자가
// "주소가 잘못됐나" 를 먼저 의심하게 되므로 호출자가 구분할 수 있게 표시한다.
class BodyTooLarge extends Error {}

async function readBody(request, limit = 8192) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new BodyTooLarge("Body too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function listDownloads() {
  await mkdir(downloadsDir, { recursive: true });
  const base = await realpath(downloadsDir).catch(() => null);
  const names = await readdir(downloadsDir);
  const files = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    // yt-dlp 가 받는 중인 조각 파일은 목록에 넣지 않는다 — 누르면 깨진 영상이 열린다.
    if (name.endsWith(".part") || name.endsWith(".ytdl")) continue;
    // 링크는 실경로가 이 폴더 안일 때만 센다 — 아니면 루트 밖 파일의 크기·시각을
    // 목록에 광고하게 된다.
    const path = await resolveInsideDownloads(name, base);
    if (!path) continue;
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) continue;
    // lastModified 는 장식이 아니다. 앱은 자동저장 슬롯을 name::size::lastModified
    // 로 찾으므로, 이 값이 없거나 뭉개지면 같은 영상을 다시 열었을 때 새 슬롯이
    // 생기고 저장해 둔 작업에 닿을 수 없다. epoch 밀리초로 넘긴다.
    // 브라우저의 File.lastModified 는 소수부를 버리므로 여기도 floor 여야 키가
    // 같아진다 — round 면 mtime 소수부가 0.5ms 이상인 파일에서 1ms 어긋난다.
    files.push({ name, size: info.size, lastModified: Math.floor(info.mtimeMs) });
  }
  files.sort((a, b) => b.lastModified - a.lastModified);
  return files;
}

// Range 를 지원해야 <video> 가 탐색할 수 있다. Content-Length 없이 청크로 내보내면
// 브라우저가 seek 를 못 하고 첫 프레임에서 멈춘 채로 재생된 것처럼 보인다.
async function serveMedia(request, response, name) {
  // 파일을 주는 자리다. 본문을 바꾸는 메서드에 파일로 답할 이유가 없다.
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end("method not allowed");
    return;
  }
  const safe = safeMediaName(name);
  if (!safe) { response.writeHead(400).end("bad name"); return; }
  const base = await realpath(downloadsDir).catch(() => null);
  const path = await resolveInsideDownloads(safe, base);
  if (!path) { response.writeHead(404).end("not found"); return; }
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) { response.writeHead(404).end("not found"); return; }

  const type = types[extname(path).toLowerCase()] ?? "application/octet-stream";
  const range = request.headers.range;
  if (!range) {
    sendFile(response, path, 200, {
      "Content-Type": type,
      "Content-Length": info.size,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    });
    return;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!match || (!match[1] && !match[2])) {
    response.writeHead(416, { "Content-Range": `bytes */${info.size}` }).end();
    return;
  }
  // 접미 범위(bytes=-500)는 끝에서 세어 준다. 끝이 파일보다 크면 잘라 준다 —
  // 거절하면 브라우저가 재생을 포기한다.
  const suffix = !match[1];
  const start = suffix ? Math.max(0, info.size - Number(match[2])) : Number(match[1]);
  const end = suffix || !match[2]
    ? info.size - 1
    : Math.min(Number(match[2]), info.size - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= info.size) {
    response.writeHead(416, { "Content-Range": `bytes */${info.size}` }).end();
    return;
  }
  sendFile(response, path, 206, {
    "Content-Type": type,
    "Content-Length": end - start + 1,
    "Content-Range": `bytes ${start}-${end}/${info.size}`,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  }, { start, end });
}

const hostedRequest = request => request.headers.origin === siteOrigin;

async function handleDownload(request, response, { approvedUrl = null } = {}) {
  if (busy) { sendJson(response, 409, { error: "Another video is already downloading." }); return; }
  busy = true;

  // 자리는 어느 종료 경로에서든 정확히 한 번 비운다. 프로세스를 띄우기 전이면
  // 자리가 확실히 내 것이고, 띄운 뒤에는 내 프로세스일 때만 비운다 — 뒤늦게
  // 도착한 이벤트가 다음 다운로드의 자리를 풀어 주면 둘이 함께 돌게 된다.
  let child = null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (child === null || runningChild === child) { runningChild = null; busy = false; }
  };

  let body;
  try {
    body = approvedUrl ? { url: approvedUrl } : JSON.parse(await readBody(request));
  } catch (error) {
    release();
    if (error instanceof BodyTooLarge) {
      // 상한을 넘긴 쪽은 나머지 본문을 계속 쓸 수 있다. 답을 다 보낸 뒤 소켓을 닫는다.
      response.writeHead(413, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(JSON.stringify({ error: "Request body too large." }), () => request.destroy());
      return;
    }
    sendJson(response, 400, { error: "Could not read the request body." });
    return;
  }
  // 검증한 값과 넘기는 값이 같아야 한다 — args 에 들어가는 것은 이 videoUrl 뿐이다.
  const videoUrl = normalizeYoutubeUrl(body?.url);
  if (!videoUrl) {
    release();
    sendJson(response, 400, { error: "Enter a YouTube URL." });
    return;
  }
  const videoId = youtubeCacheId(videoUrl);
  if (videoId) {
    const files = await listDownloads().catch(() => []);
    const cached = matchingDownloadedVideo(files, videoId);
    if (cached) {
      release();
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
      response.end(`data: ${JSON.stringify({ phase: "done", file: cached, reused: true })}\n\n`);
      return;
    }
  }
  if (!ytDlp) {
    release();
    sendJson(response, 503, { error: "The verified yt-dlp is not ready. Restart or update the Local Runner and check its setup log. You can still open a video file." });
    return;
  }
  try {
    await mkdir(downloadsDir, { recursive: true });
  } catch (error) {
    release();
    sendJson(response, 500, { error: `Could not create the download folder: ${error.message}` });
    return;
  }

  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
  });
  const send = (event) => {
    if (response.writableEnded || response.destroyed) return;
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  // 인자는 배열로 넘긴다. shell: true 를 쓰면 주소 안의 문자가 셸 명령이 된다.
  const args = [
    ...(apiOnly ? ["--ignore-config", "--js-runtimes", `node:${process.execPath}`] : []),
    "-f", "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
    "--merge-output-format", "mp4",
    "--newline", "--no-simulate", "--progress",
    "--print", 'after_move:score-info:%(.{filepath,title,track,artist})j',
    "--no-playlist",
    "-o", join(downloadsDir, "%(title)s [%(id)s].%(ext)s"),
  ];
  // 쿠키는 기본으로 쓰지 않는다(스펙 5.2). 봇 차단으로 실패했을 때만 UI 가
  // 다시 시도를 제안하고, 그때 무엇을 읽는지 화면에 밝힌다.
  const useCookies = Boolean(approvedUrl || (!apiOnly && body.useCookies && request.headers.origin !== siteOrigin));
  if (useCookies) args.push("--cookies-from-browser", "chrome", "--retries", "0", "--extractor-retries", "0");
  args.push(videoUrl);

  // spawn 은 인자가 성립하지 않으면 동기로 throw 한다. SSE 헤더가 이미 나갔으므로
  // 여기서 잡지 않으면 바깥 catch 의 writeHead 가 다시 던져 프로세스가 죽는다.
  // detached 는 자식에게 제 프로세스 그룹을 준다 — 병합에 띄운 ffmpeg 까지
  // 한꺼번에 끝낼 수 있어야 끊긴 다운로드가 디스크를 계속 쓰지 않는다.
  try {
    child = spawn(ytDlp, args, { cwd: root, detached: true });
  } catch (error) {
    release();
    send({ phase: "failed", error: `Could not start yt-dlp: ${error.message}` });
    response.end();
    return;
  }
  runningChild = child;
  let destination = "";
  let musicInfo;
  // 실패 사유는 마지막 줄이 아닐 수 있다. 줄을 모아 두되 개수를 묶고, 봇 차단
  // 신호는 잘려 나가도 잃지 않게 따로 기억한다.
  const stderrLines = [];
  let loginRequired = false;
  let rateLimited = false;

  // 종료는 한 번만 알린다. yt-dlp 가 없으면 error 와 close 가 잇달아 오는데,
  // 둘 다 응답을 끝내려 하면 두 번째 write 가 프로세스를 죽인다.
  let settled = false;
  const settle = (event) => {
    if (settled) return;
    settled = true;
    send(event);
    response.end();
  };
  const readLines = (stream, onLine) => {
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) onLine(line);
      // 개행 없는 출력이 계속 오면 버퍼가 끝없이 자란다. 상한에서 끊어 흘려보내면
      // 표시가 조금 이상해질 뿐 메모리는 묶인다.
      while (buffer.length > MAX_LINE) {
        onLine(buffer.slice(0, MAX_LINE));
        buffer = buffer.slice(MAX_LINE);
      }
    });
    // 마지막 줄에는 개행이 없을 수 있다. 실패 사유가 거기 있으면 놓친다.
    stream.on("end", () => {
      if (!buffer) return;
      const rest = buffer;
      buffer = "";
      onLine(rest);
    });
  };

  readLines(child.stdout, (line) => {
    if (line.startsWith("score-info:")) {
      try {
        const { filepath, title, track, artist } = JSON.parse(line.slice("score-info:".length));
        if (typeof filepath === "string") {
          destination = filepath;
          musicInfo = { title, track, artist };
        }
      } catch { /* Older downloaders can still supply a filename. */ }
      return;
    }
    const progress = parseYtdlpProgress(line);
    if (progress) { send({ phase: "downloading", ...progress }); return; }
    const found = parseYtdlpDestination(line);
    if (found) { destination = found; send({ phase: "target", name: found }); return; }
    if (!useCookies) send({ phase: "log", line });
  });
  readLines(child.stderr, (line) => {
    if (line.trim()) {
      stderrLines.push(line);
      if (stderrLines.length > STDERR_LINES) stderrLines.shift();
      if (/sign in to confirm|not a bot/i.test(line)) loginRequired = true;
      if (/\b429\b|too many requests|rate.limit/i.test(line)) rateLimited = true;
    }
    if (!useCookies) send({ phase: "log", line });
  });

  child.on("error", (error) => {
    // close 가 반드시 뒤따른다는 Node 동작에 기대지 않고 여기서도 자리를 비운다.
    release();
    settle({
      phase: "failed",
      error: error.code === "ENOENT"
        ? "Could not find yt-dlp. Install it and try again."
        : String(error.message ?? error),
    });
  });

  child.on("close", async (code) => {
    release();
    if (settled) return;
    if (code === 0) {
      const files = await listDownloads().catch(() => []);
      // yt-dlp 가 알려준 경로의 파일명이 목록에 있으면 그것을, 없으면 가장
      // 최근 파일을 고른다(병합 과정에서 확장자가 바뀌는 일이 있다).
      const base = destination.split(/[\\/]/).pop() ?? "";
      const exact = files.find((item) => item.name === base);
      const file = useCookies ? (exact && runnerVideo.test(exact.name) ? exact : null) : exact ?? files[0] ?? null;
      settle({ phase: "done", file: file && musicInfo && file.name === base ? { ...file, metadata: musicInfo } : file });
    } else {
      settle({
        phase: "failed",
        error: rateLimited ? "YouTube is limiting requests (429). Try later or open a video file."
          : useCookies ? "The Chrome retry did not finish. Check that you’re signed in to YouTube in Chrome, or open a video file."
          : pickYtdlpError(stderrLines) || `yt-dlp exited with code ${code}.`,
        canRetryWithCookies: !apiOnly && !useCookies && loginRequired && !rateLimited,
        ...(apiOnly && hostedRequest(request) && !useCookies && loginRequired && !rateLimited
          ? { chromeRetry: createChromeRetry(videoUrl) } : {}),
      });
    }
  });

  // 브라우저가 연결을 끊으면 받던 것도 멈춘다. request 에 걸면 불리지 않는다 —
  // 본문을 for await 로 읽고 나면 request 는 이미 닫혀 있다. response 의 close 는
  // 온다. 자리는 프로세스가 실제로 죽은 뒤(child 의 close)에 비워야 죽는 중인
  // 것과 새것이 겹치지 않는다.
  response.on("close", () => {
    if (settled) return;
    settled = true;
    killTree(child);
  });
}

const server = createServer(async (request, response) => {
  try {
    // 브라우저는 Host 를 위조하지 못한다. 루프백 이름만 받으면, 공격자가 자기
    // 도메인을 127.0.0.1 로 재바인딩해(DNS rebinding) 남의 페이지에서 이 서버를
    // same-origin 으로 읽는 길이 막힌다 — 그 길이 열리면 프로젝트 루트의 모든
    // 파일과 받아 둔 영상, 로그의 홈 경로가 함께 나간다.
    if (!isLoopbackHost(request.headers.host)) {
      response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" }).end("forbidden host");
      return;
    }
    const rawPath = (request.url ?? "/").split("?")[0].split("#")[0];
    const origin = request.headers.origin;
    if (apiOnly && rawPath === "/chrome-retry") {
      const localOrigin = `http://127.0.0.1:${port}`;
      if (request.headers.host !== `127.0.0.1:${port}`) {
        sendJson(response, 403, { error: "Open the Local Runner on this computer." });
        return;
      }
      if (request.method === "GET") {
        const params = new URL(request.url, localOrigin).searchParams;
        renderChromeRetry(response, Boolean(lookupChromeRetry(params.get("ticket"))), params.get("embed") === "1");
        return;
      }
      if (request.method !== "POST" || origin !== localOrigin || request.headers["sec-fetch-site"] !== "same-origin"
          || request.headers["content-type"] !== "application/json") {
        sendJson(response, 403, { error: "Approve the retry on the Local Runner’s confirmation page." });
        return;
      }
      let ticket;
      try { ({ ticket } = JSON.parse(await readBody(request))); }
      catch { sendJson(response, 400, { error: "Invalid retry request." }); return; }
      if (busy) { sendJson(response, 409, { error: "Another video is already downloading." }); return; }
      const approvedUrl = lookupChromeRetry(ticket, true);
      if (!approvedUrl) { sendJson(response, 410, { error: "This retry expired or was already used." }); return; }
      await handleDownload(request, response, { approvedUrl });
      return;
    }
    const hosted = origin === siteOrigin;
    const endpointMethod = rawPath === "/api/download" ? "POST"
      : rawPath === "/api/runner-status" || rawPath === "/api/downloads" || rawPath.startsWith("/media/") ? "GET" : null;
    if (hosted && endpointMethod) {
      response.setHeader("Access-Control-Allow-Origin", siteOrigin);
      response.setHeader("Vary", "Origin");
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Methods": endpointMethod,
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Allow-Private-Network": "true",
        }).end();
        return;
      }
      if (request.method !== endpointMethod) { response.writeHead(405).end(); return; }
    } else if (!isAllowedOrigin(origin, port)) {
      sendJson(response, 403, { error: "Cross-origin request rejected." });
      return;
    }
    if (apiOnly && !endpointMethod) {
      sendJson(response, 404, { error: "Open the editor at " + siteOrigin });
      return;
    }

    if (rawPath === "/api/runner-status" && request.method === "GET") {
      sendJson(response, 200, { runner: "scorextract-v2" });
      return;
    }
    if (rawPath === "/api/download" && request.method === "POST") {
      await handleDownload(request, response);
      return;
    }
    if (rawPath === "/api/downloads" && request.method === "GET") {
      sendJson(response, 200, { files: (await listDownloads()).filter(file => !hosted || runnerVideo.test(file.name)) });
      return;
    }
    if (rawPath.startsWith("/media/")) {
      const name = decodeURIComponent(rawPath.slice("/media/".length));
      if (hosted && !runnerVideo.test(name)) { response.writeHead(404).end(); return; }
      await serveMedia(request, response, name);
      return;
    }

    // 파일을 주는 자리다. 본문을 바꾸는 메서드에 파일로 답할 이유가 없다.
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, {
        Allow: "GET, HEAD",
        "Content-Type": "text/plain; charset=utf-8",
      }).end("method not allowed");
      return;
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    let path = join(root, normalize(decodeURIComponent(url.pathname)));
    // 접두사 비교로는 형제 디렉토리(score-track-viewer-x)가 안으로 판정된다.
    if (!isInside(path, root)) { response.writeHead(403).end("forbidden"); return; }
    const info = await stat(path).catch(() => null);
    if (info?.isDirectory()) path = join(path, "index.html");
    const body = await readFile(path);
    response.writeHead(200, {
      // 확장자는 소문자로 찾는다 — .PNG 가 octet-stream 으로 나가면 브라우저가
      // 그림으로 그리지 않는다. serveMedia 와 같은 규칙이다.
      "Content-Type": types[extname(path).toLowerCase()] ?? "application/octet-stream",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
    });
    response.end(body);
  } catch {
    // 헤더가 이미 나갔으면 writeHead 가 다시 던진다. 그 예외는 async 핸들러의
    // rejection 이 되어 Node 24 기본 정책으로 프로세스를 죽인다 — 요청 하나로
    // 도구가 내려가는 길이다. 그때는 소켓만 닫는다.
    if (response.headersSent || response.writableEnded || response.destroyed) {
      response.destroy();
      return;
    }
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
  }
});

// Ctrl+C 로 서버를 끄면 받던 yt-dlp 도 함께 끝낸다 — 자식에게 제 프로세스 그룹을
// 줬으므로 터미널의 신호가 자식에게 전달되지 않고, 그냥 두면 재부모화되어 계속
// 받는다.
const shutdown = (code) => {
  killTree(runningChild);
  process.exit(code);
};
process.on("SIGINT", () => shutdown(130));
process.on("SIGTERM", () => shutdown(143));

function listen(candidate) {
  return new Promise((resolve, reject) => {
    const fail = error => {
      server.off("listening", ready);
      reject(error);
    };
    const ready = () => {
      server.off("error", fail);
      resolve(server.address().port);
    };
    server.once("error", fail);
    server.once("listening", ready);
    server.listen(candidate, "127.0.0.1");
  });
}

function openBrowser(url) {
  const opener = spawn(
    process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open",
    process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url],
    { stdio: "ignore", detached: true },
  );
  opener.on("error", () => console.warn("Open the address above in your browser."));
  opener.on("exit", code => { if (code) console.warn("Open the address above in your browser."); });
  opener.unref();
}

async function start() {
  let previousPort;
  if (portFile) {
    const [actual, preferred] = (await readFile(portFile, "utf8").catch(() => "")).split(/\s+/).map(Number);
    if (preferred === preferredPort && Number.isInteger(actual) && actual >= 1 && actual <= 65535) {
      previousPort = actual;
    }
  }
  const nearby = Array.from({ length: Math.min(8, 65535 - preferredPort) }, (_, i) => preferredPort + i + 1);
  const candidates = launchDir
    ? [...new Set([previousPort, preferredPort, ...nearby, 0].filter(p => p !== undefined))]
    : [preferredPort];
  for (const candidate of candidates) {
    try {
      port = await listen(candidate);
      break;
    } catch (error) {
      if (error.code !== "EADDRINUSE" || candidate === candidates.at(-1)) throw error;
      console.log(`Port ${candidate} is in use. Trying another port.`);
    }
  }

  if (apiOnly) {
    const editorUrl = `${siteOrigin}/?port=${port}`;
    console.log(`Runner ready on port ${port}. Press Ctrl+C to stop.\nOpen editor      ${editorUrl}`);
    if (portFile) {
      const temp = `${portFile}.${process.pid}.tmp`;
      try {
        await writeFile(temp, `${port}\n${preferredPort}\n`, { mode: 0o600 });
        await rename(temp, portFile);
      } catch {
        await rm(temp, { force: true }).catch(() => {});
        console.warn("Could not save the Local Runner port. Use the editor link printed above.");
      }
    }
    if (process.env.SCOREXTRACT_OPEN_EDITOR === "true") openBrowser(editorUrl);
    return;
  }
  const editorUrl = `http://127.0.0.1:${port}/`;
  console.log(`Getting started  ${editorUrl}guide/\nOpen editor      ${editorUrl}\nPress Ctrl+C to stop.`);
  if (process.env.SCORE_SCOPE_OPEN === "true") openBrowser(editorUrl);
}

start().catch(error => {
  if (error.code === "EADDRINUSE") console.error(`Port ${preferredPort} is in use. Stop the existing server or change the port in scorextract.config.json and restart.`);
  else console.error("ScoreXtract could not listen:", error.message);
  process.exitCode = 1;
});
