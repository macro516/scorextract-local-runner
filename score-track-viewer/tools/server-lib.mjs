// 서버가 쓰는 판단들. 소켓도 파일도 건드리지 않는다(경로 구분자만 빌려 쓴다) —
// 그래야 node:test 로 서버를 띄우지 않고 검증된다.

import { sep } from "node:path";

export const ALLOWED_HOSTS = [
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
];

// 호스트를 문자열 포함으로 검사하면 evil.com/youtube.com 과
// youtube.com.evil.com 이 통과한다. 반드시 파싱한 hostname 과 정확히 비교한다.
//
// 참/거짓이 아니라 **yt-dlp 에 넘길 문자열**을 돌려준다. 검사한 값과 넘기는 값이
// 다르면 호스트 검사는 보장이 아니다 — href 는 앞뒤 공백을 잘라 내고 탭·CR·LF 를
// 지우고 NUL 을 %00 으로 감싸므로, 이 값을 그대로 인자로 쓰면 검사한 호스트와
// 실제로 가는 주소가 늘 일치하고 인자에 NUL 이 남지 않는다.
export function normalizeYoutubeUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!ALLOWED_HOSTS.includes(url.hostname.toLowerCase())) return null;
  return url.href;
}

// Only match the stable video ID, not titles, query order, or share parameters.
export function youtubeCacheId(raw) {
  const normalized = normalizeYoutubeUrl(raw);
  if (!normalized) return null;
  const url = new URL(normalized);
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const [part, next] = url.pathname.split("/").filter(Boolean);
  const id = host === "youtu.be" ? part
    : ["embed", "shorts", "live"].includes(part) ? next
    : part === "watch" ? url.searchParams.get("v") : null;
  return /^[A-Za-z0-9_-]{11}$/.test(id ?? "") ? id : null;
}

export function matchingDownloadedVideo(files, id) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(id ?? "")) return null;
  return files.find(file => file.size > 0
    && / \[([A-Za-z0-9_-]{11})\]\.(?:mp4|mkv|webm|m4v|mov)$/i.exec(file.name)?.[1] === id) ?? null;
}

// 브라우저는 Host 헤더를 위조하지 못한다. 루프백 이름만 받으면 공격자가 자기
// 도메인을 127.0.0.1 로 재바인딩해도(DNS rebinding) 브라우저가 보내는 Host 가
// 그 도메인이므로 여기서 걸린다. Host 가 없는 요청(HTTP/1.0·직접 만든 소켓)은
// 브라우저가 아니라 사용자 본인의 도구이므로 통과시킨다.
export function isLoopbackHost(host) {
  if (typeof host !== "string" || !host) return true;
  const name = host.startsWith("[")
    ? host.slice(1, host.indexOf("]"))
    : host.split(":")[0];
  const bare = name.toLowerCase();
  return bare === "127.0.0.1" || bare === "localhost" || bare === "::1";
}

// 상태를 바꾸는 요청에 붙은 Origin 을 본다. CORS 는 응답을 **읽는** 것만 막고
// 부작용은 막지 못한다 — Content-Type: text/plain 인 POST 는 preflight 없이
// 지나가므로, 남의 페이지가 응답을 못 읽어도 다운로드는 시작된다. Origin 이 없는
// 요청은 브라우저 밖(curl·앱)이라 통과시킨다.
export function isAllowedOrigin(origin, port) {
  if (typeof origin !== "string" || !origin) return true;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:") return false;
  if (Number(url.port || 80) !== Number(port)) return false;
  return isLoopbackHost(url.hostname);
}

// 담김 여부를 접두사 비교로 판단하면 안 된다 — 루트가 /a/score-track-viewer 일 때
// /a/score-track-viewer-x 가 안으로 판정된다. 구분자 경계까지 확인한다.
export function isInside(target, parent) {
  if (typeof target !== "string" || typeof parent !== "string" || !parent) return false;
  if (target === parent) return true;
  return target.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

// yt-dlp --newline 이 내는 진행률 줄. 크기가 추정치면 앞에 ~ 가 붙고,
// 속도·ETA 는 Unknown 일 수 있다.
const PROGRESS = /^\[download\]\s+([\d.]+)%\s+of\s+~?\s*(\S+)(?:\s+at\s+(.+?))?(?:\s+ETA\s+(\S+))?$/;

export function parseYtdlpProgress(line) {
  if (typeof line !== "string") return null;
  const match = PROGRESS.exec(line.trim());
  if (!match) return null;
  return {
    percent: Number(match[1]),
    size: match[2] ?? "",
    speed: (match[3] ?? "").trim(),
    eta: match[4] ?? "",
  };
}

const DESTINATION = /^\[download\]\s+Destination:\s+(.+)$/;
const MERGED = /^\[Merger\]\s+Merging formats into\s+"(.+)"$/;

export function parseYtdlpDestination(line) {
  if (typeof line !== "string") return null;
  const trimmed = line.trim();
  const destination = DESTINATION.exec(trimmed);
  if (destination) return destination[1];
  const merged = MERGED.exec(trimmed);
  if (merged) return merged[1];
  return null;
}

// 봇 차단·요청 과다는 쿠키로 넘어가는 일이 많다. yt-dlp 가 이 말을 stderr 어디에
// 두든 찾아야 한다 — 마지막 줄만 보면 뒤에 트레이스백이 붙는 순간 신호가 사라진다.
// "cookies" 를 그냥 찾으면 "Extracting cookies from chrome" 같은 정상 로그도
// 걸리므로 yt-dlp 가 차단할 때 실제로 쓰는 문구만 본다.
const BOT_BLOCK = /sign in to confirm|not a bot|--cookies|\b429\b|too many requests/i;

export function isBotBlockMessage(line) {
  return typeof line === "string" && BOT_BLOCK.test(line);
}

// 실패 사유도 마지막 줄이 아닐 수 있다. ERROR: 로 시작하는 마지막 줄을 사유로
// 쓰고, 그런 줄이 없으면 마지막 비어 있지 않은 줄로 물러난다.
export function pickYtdlpError(lines) {
  if (!Array.isArray(lines)) return "";
  const trimmed = lines.map((line) => String(line ?? "").trim()).filter(Boolean);
  const errors = trimmed.filter((line) => /^error:/i.test(line));
  return errors.at(-1) ?? trimmed.at(-1) ?? "";
}

// 받아 둔 파일을 서빙할 때 쓴다. 경로 구분자와 상위 참조가 들어 있으면
// 디렉토리를 벗어나는 요청이므로 **정화하지 않고 거절한다** — 정화는 남은
// 우회를 놓치기 쉽고, 여기서 필요한 것은 "받아 둔 파일 하나의 이름" 뿐이다.
export function safeMediaName(name) {
  if (typeof name !== "string" || !name) return null;
  if (name === "." || name === "..") return null;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return null;
  return name;
}
