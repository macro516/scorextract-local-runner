import { randomBytes } from "node:crypto";

const tickets = new Map();
const ttl = 10 * 60 * 1000;
const tokenPattern = /^[a-f0-9]{48}$/;

export function createChromeRetry(url) {
  const now = Date.now();
  for (const [key, value] of tickets) if (value.expires <= now) tickets.delete(key);
  if (tickets.size >= 32) tickets.delete(tickets.keys().next().value);
  const token = randomBytes(24).toString("hex");
  tickets.set(token, { url, expires: now + ttl });
  return token;
}

export function lookupChromeRetry(token, consume = false) {
  if (typeof token !== "string" || !tokenPattern.test(token)) return null;
  const ticket = tickets.get(token);
  if (!ticket || ticket.expires <= Date.now()) {
    tickets.delete(token);
    return null;
  }
  if (consume) tickets.delete(token);
  return ticket.url;
}

const pageScript = String.raw`
const status = document.getElementById("status");
const btn = document.getElementById("retry");
const doneLink = document.getElementById("open");
const token = new URLSearchParams(location.search).get("ticket");
const embedded = window.parent !== window;
const report = (phase, detail = {}) => {
  if (embedded) window.parent.postMessage({ type: "scorextract-chrome-retry", phase, ...detail }, "https://scorextract.pages.dev");
};
if (embedded) document.documentElement.classList.add("embedded");
report("ready");
if (embedded) new ResizeObserver(() => report("resize", { height: document.body.scrollHeight + 12 })).observe(document.body);
// Do not leave the one-time token in browser history.
history.replaceState(null, "", location.pathname);
btn.addEventListener("click", async event => {
  if (!event.isTrusted || !navigator.userActivation?.isActive) return;
  btn.disabled = true;
  status.textContent = "Starting download with Chrome…";
  try {
    const result = await fetch("/chrome-retry", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket: token }), credentials: "omit", redirect: "error",
    });
    if (!result.ok || !result.body) throw new Error("This retry is no longer available. Return to ScoreXtract and try again.");
    const reader = result.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finished = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop() || "";
      for (const part of parts) {
        if (!part.startsWith("data: ")) continue;
        const event = JSON.parse(part.slice(6));
        if (event.phase === "downloading" && Number.isFinite(event.percent)) status.textContent = "Downloading " + Math.round(event.percent) + "%…";
        if (event.phase === "failed") throw new Error(event.error);
        if (event.phase === "done" && event.file?.name) {
          finished = true;
          if (embedded) {
            status.textContent = "Download complete. Opening the video…";
            report("done", { name: event.file.name });
            continue;
          }
          const url = new URL("https://scorextract.pages.dev/");
          url.searchParams.set("port", location.port);
          url.hash = "local-video=" + encodeURIComponent(event.file.name);
          doneLink.href = url;
          doneLink.hidden = false;
          status.textContent = "Download complete.";
          doneLink.focus();
        }
      }
    }
    if (!finished) throw new Error("The download did not finish. You can open a video file in ScoreXtract instead.");
  } catch (err) {
    status.textContent = err.message;
  }
});
`;

export function renderChromeRetry(response, valid, embed = false) {
  const nonce = randomBytes(18).toString("base64");
  response.writeHead(valid ? 200 : 410, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'nonce-" + nonce + "'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors " + (embed ? "https://scorextract.pages.dev" : "'none'") + "; base-uri 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    ...(!embed ? { "X-Frame-Options": "DENY" } : {}),
    "X-Content-Type-Options": "nosniff",
  });
  response.end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ScoreXtract Local Runner</title><style>body{font:1rem/1.5 system-ui;margin:clamp(1rem,6vw,4rem) auto;max-width:42rem;padding:0 1rem;color:#20283b}button{background:#243f82;color:white;border:0;border-radius:.5rem;padding:.7em 1em;cursor:pointer;font:inherit}button:disabled{opacity:.6;cursor:wait}a{color:#243f82}footer{margin-top:1.6rem}.embedded body{margin:0;max-width:none;padding:12px;font-size:.92rem;background:#f6f8ff}.embedded h1{font-size:1.1rem;margin:.1rem 0}.embedded p{margin:.4rem 0 .65rem}.embedded footer,.embedded main>p:first-child{display:none}</style><main><p>ScoreXtract Local Runner · This computer</p><h1>Retry with Chrome?</h1>' + (
    valid
    ? '<p>YouTube asked for sign-in. This retry lets the Local Runner read Chrome’s cookie store on this computer and use your YouTube session for this one download. The ScoreXtract website does not receive your cookies. Don’t use a work or shared Chrome profile unless its policy permits it.</p><button id="retry">Retry using Chrome sign-in</button><p id="status" role="status"></p><p><a id="open" hidden>Open downloaded video in ScoreXtract ↗</a></p><script nonce="' + nonce + '">' + pageScript + '</script>'
    : '<p>This retry request expired or was already used. Start a new import in ScoreXtract.</p>'
  ) + '<footer><a href="https://scorextract.pages.dev/" rel="noreferrer">Return to ScoreXtract</a></footer></main></html>');
}

