# ScoreXtract Local Runner

This repository contains only the open-source desktop companion for [ScoreXtract](https://scorextract.pages.dev/), not the web editor. The runner fetches supported YouTube videos the user has permission to use and serves the downloaded files to the editor over the local loopback interface (127.0.0.1). Only videos that already show the score work with ScoreXtract. Local-file import does not require the runner.

## Review and run without installing a background service

1. On the release page, look for the **scorextract-runner.zip** asset and its SHA-256 in **SHA256SUMS.txt**. Unzip the whole folder.
2. Review `start.mjs`, `launcher/`, and `score-track-viewer/tools/`. No binaries are bundled: the launchers obtain pinned, checksum-verified versions of Node.js (if needed), yt-dlp, and FFmpeg. An internet connection is needed for first-time setup and YouTube imports.
3. From the extracted folder, on macOS run `sh ./ScoreXtract.command` in Terminal, on Windows open `ScoreXtract.cmd`, or on Linux run `sh ./ScoreXtract.sh`. Keep the terminal open. Use the editor URL printed by the runner and stop it with Ctrl+C when finished. No background service is installed by this path. The launchers are not signed or notarized.

To verify the archive, run `shasum -a 256 scorextract-runner.zip` on macOS, `sha256sum scorextract-runner.zip` on Linux, or `Get-FileHash .\scorextract-runner.zip -Algorithm SHA256` in Windows PowerShell. Compare against the release checksum.

## Local data and optional Chrome sign-in

Downloads go to the `downloadsDir` in `scorextract.config.json` and are reused when the same video is requested again. The editor can read files the runner serves from that directory. Keep it dedicated to ScoreXtract. Normal downloads do not use Chrome cookies. If YouTube requests sign-in, the optional **Retry with Chrome sign-in** flow asks for confirmation before the runner invokes yt-dlp with access to the local Chrome profile. Cookies are not sent to ScoreXtract's hosted editor. The request still goes to YouTube. You can decline and open a video file instead.

For optional **start at sign-in** setup and removal instructions, see the [installation guide](https://scorextract.pages.dev/guide/#installation). The background-service installers are in `launcher/` so you can inspect them first.

## Release files and license

The first public tag records the runner code. The release ZIP includes the same runner files plus the MIT license under a `ScoreXtract/` folder. The source repository also includes documentation and the release checksum. The runner source is MIT-licensed; external runtime tools are distributed separately under their own licenses.
