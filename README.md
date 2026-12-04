<div align="center">

<img src="assets/logo.svg" alt="Media Grabber" width="560" />

### Free, open-source video downloader Chrome extension: save any video as one MP4, any stream (m3u8) as MP4, any audio as MP3

<a href="https://chromewebstore.google.com/detail/ddabljeecabankgggocbidpkhgiggjeo">
  <img src="https://img.shields.io/badge/Chrome%20Web%20Store-Install%20Now-4f46e5?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Install from the Chrome Web Store" />
</a>
<a href="https://chromewebstore.google.com/detail/ddabljeecabankgggocbidpkhgiggjeo/reviews">
  <img src="https://img.shields.io/badge/Rate%20it-5%20stars-f5b301?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Rate Media Grabber on the Chrome Web Store" />
</a>

<br /><br />

[![Chrome Web Store Version](https://img.shields.io/chrome-web-store/v/ddabljeecabankgggocbidpkhgiggjeo?label=version)](https://chromewebstore.google.com/detail/ddabljeecabankgggocbidpkhgiggjeo)
[![Chrome Web Store Users](https://img.shields.io/chrome-web-store/users/ddabljeecabankgggocbidpkhgiggjeo?label=users)](https://chromewebstore.google.com/detail/ddabljeecabankgggocbidpkhgiggjeo)
[![Chrome Web Store Rating](https://img.shields.io/chrome-web-store/rating/ddabljeecabankgggocbidpkhgiggjeo?label=rating)](https://chromewebstore.google.com/detail/ddabljeecabankgggocbidpkhgiggjeo)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-4f46e5.svg)](LICENSE)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-22c55e.svg)](CONTRIBUTING.md)
[![Stars](https://img.shields.io/github/stars/riponcm/media-grabber?style=social)](https://github.com/riponcm/media-grabber/stargazers)

</div>

---

**Media Grabber is a free, open-source video downloader extension for Chrome.** It finds the
video or audio playing on a web page and saves it in one click: video and sound together as one
MP4, HLS (`.m3u8`) and DASH streams converted to MP4, and audio as MP3. Everything happens inside
your browser, with no FFmpeg, no companion app, no account and no tracking.

_An open-source project by **[Matily](https://matily.org)**, a non-profit that builds free software for everyone._

<p align="center">
  <a href="https://chromewebstore.google.com/detail/ddabljeecabankgggocbidpkhgiggjeo/reviews">
    <img src="assets/review-card.svg" alt="Enjoying Media Grabber? Leave a 5-star review on the Chrome Web Store" width="820" />
  </a>
</p>

> If this project saves you time, please leave a review on the
> [Chrome Web Store](https://chromewebstore.google.com/detail/ddabljeecabankgggocbidpkhgiggjeo/reviews) and give the repository a star. Both help other people find it.

## Contents

- [Demo video](#demo-video)
- [Features](#features)
- [Screenshots](#screenshots)
- [Install](#install)
- [How to use it](#how-to-use-it)
- [What it can and cannot save](#what-it-can-and-cannot-save)
- [Frequently asked questions](#frequently-asked-questions)
- [How it works](#how-it-works)
- [License](#license)

## Demo video

A 52-second tour of everything Media Grabber does:

https://github.com/user-attachments/assets/7cd72338-f115-4c72-8eeb-26841d8cf0b2

If the player does not load, the same video is in this repository:
[assets/promo.mp4](assets/promo.mp4) (1.9 MB).

## Features

- **One card per video.** The popup shows the video that is playing, with a preview, its title,
  length, quality and size, and one **Download video** button. Other qualities and other videos
  on the page are folded away instead of filling the list.
- **Video and sound in one file.** Many sites send picture and sound separately. Media Grabber
  downloads both and joins them into a single MP4 (or WebM) in the browser, without re-encoding,
  so quality is unchanged.
- **HLS and DASH stream downloader.** Reads `.m3u8` and `.mpd` playlists, picks the best quality
  (1080p, 4K where offered) and saves the stream as one MP4 file.
- **Audio only, as MP3.** Saves just the sound as an MP3 that every player and phone opens, or
  keeps the original file if you prefer.
- **Players with no file to download.** For players that stream from memory, Media Grabber saves
  what the player has loaded, shows how much of the video is captured, and can capture the whole
  video by playing it muted at high speed.
- **Right-click downloads.** Two entries on any page: *Download this video* and *Download audio
  only*.
- **Tab audio recorder.** A side panel records tab audio, microphone or both, with a live
  waveform, pause and resume, and WebM or WAV output.
- **Private by design.** No accounts, no analytics, no external servers. Nothing leaves your
  computer except the downloads you ask for.

## Screenshots

<div align="center">

<img src="assets/screenshot-one-click.png" alt="Video downloader Chrome extension popup: the playing video with Download video and Audio only buttons" width="820" />

<br />

<img src="assets/screenshot-quality.png" alt="Choosing 4K, 1080p, 720p or 480p quality before downloading a video" width="820" />

<br />

<img src="assets/screenshot-mp3.png" alt="Saving a song as MP3 from a web page" width="820" />

<br />

<img src="assets/screenshot-capture.png" alt="Capturing a whole video at high speed from a player with no download link" width="820" />

<br />

<img src="assets/screenshot-streams.png" alt="HLS m3u8 stream being joined into one MP4 file in the browser" width="820" />

<br />

<img src="assets/screenshot-recorder.png" alt="Browser tab audio recorder with a live waveform" width="820" />

</div>

## Install

### From the Chrome Web Store (recommended)

**[Install Media Grabber](https://chromewebstore.google.com/detail/ddabljeecabankgggocbidpkhgiggjeo)**: one click, with automatic updates.
It also works in other Chromium browsers that accept Chrome Web Store extensions, such as
Microsoft Edge and Brave.

### Version 1.3.0 before it reaches the Chrome Web Store

Version 1.3.0 is waiting for Chrome Web Store review. You can install it now from GitHub:

1. Download **[media-grabber-v1.3.0.zip](https://github.com/riponcm/media-grabber/releases/download/v1.3.0/media-grabber-v1.3.0.zip)** from the [1.3.0 release](https://github.com/riponcm/media-grabber/releases/tag/v1.3.0).
2. Unzip it to a folder you will keep (Chrome loads the extension from that folder).
3. Open `chrome://extensions` and turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the unzipped folder.
5. If you also have the store version installed, turn it off on the same page so only one
   copy runs.

A version loaded this way does not update by itself. When 1.3.0 is live on the Chrome Web
Store, remove it and use the store version to get automatic updates.

### From source

No build step is needed:

1. Download or clone this repository.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the project folder.
4. Pin **Media Grabber** from the extensions menu.

## How to use it

1. Open the page and start playing the video or audio.
2. Click the Media Grabber icon.
3. Press **Download video**, or **Audio only** for an MP3.

To pick a different quality, open the arrow next to the buttons. To save a video without opening
the popup, right-click the page and choose **Download this video**.

## What it can and cannot save

| Media | Result |
| --- | --- |
| Direct video and audio files (`mp4`, `webm`, `mp3`, `m4a`, ...) | Saved in one click |
| Video and sound sent as separate files | Joined into one MP4 |
| HLS streams (`.m3u8`) | Saved as one MP4, best quality first |
| DASH streams (`.mpd`) with direct file links | Saved as one MP4 |
| Players that stream from memory (MediaSource) | The loaded part is saved, or the whole video with *Capture whole video* |
| Audio of any of the above | Saved as MP3 |
| Files a site scrambles for its own player | Not saved; the popup says so |
| DRM-protected media (Netflix, Spotify, ...) | Not saved; DRM is never bypassed |

## Frequently asked questions

### What is the best free, open-source video downloader extension for Chrome?

Media Grabber is a free, open-source (GPL v3) video downloader extension for Chrome. It saves
videos as one MP4 with sound, converts HLS (m3u8) streams to MP4 and saves audio as MP3, all
inside the browser, with no FFmpeg, no companion app and no tracking. Its full source code is in
this repository.

### How do I download a video from a website that has no download button?

Play the video, click the Media Grabber icon, and press **Download video**. The extension sees
what the page loads, so it can save videos that have no download button.

### How do I download an m3u8 (HLS) stream as MP4 in Chrome?

Open the page that plays the stream, start it, click Media Grabber and press **Download
video**. The extension reads the `.m3u8` playlist, picks the best quality, downloads every
segment and saves one MP4 file. You do not need FFmpeg or any other program.

### Why did my downloaded video have no sound?

Some sites send the picture and the sound as two separate files. Older tools save only the
picture. Media Grabber downloads both and joins them into one MP4, so the file has sound.

### Do I need FFmpeg or a companion app?

No. Joining video and sound, converting streams to MP4 and converting audio to MP3 all happen
inside the extension. For advanced users, Media Grabber can still copy a ready-made FFmpeg
command (turn on **Advanced** in the popup).

### How do I download only the audio as MP3?

Press **Audio only** on the video's card, or right-click the page and choose **Download audio
only**. The sound is saved as a 192 kbps MP3.

### Is there an open-source alternative to Video DownloadHelper?

Yes. Media Grabber is a free, open-source video downloader for Chrome under the GPL v3 that
saves videos, HLS streams and audio without a companion app.

### Why does the popup say a file cannot be saved?

Some sites send their audio or video in a scrambled form that only their own player can decode.
Saving those bytes would give a file that nothing can play, so Media Grabber tells you instead.
If the site has its own download button, use that.

### Can it download Netflix, Spotify or other DRM-protected media?

No. That content is encrypted with DRM, and Media Grabber does not try to get around it.

### Can I record audio that is playing in a browser tab?

Yes. Open the recorder side panel and choose tab audio, microphone or both. You get a live
waveform, pause and resume, and WebM or WAV output.

### Does Media Grabber collect any of my data?

No. There are no accounts, no analytics and no external servers. Detection, downloading,
merging and recording all happen in your browser, and the source code is public here.

### Is Media Grabber free?

Yes. It is free and open source under the GNU GPL v3, with no paid tier, no ads and no upsells.
It is made by [Matily](https://matily.org), a non-profit.

## How it works

```
  network responses ─► background worker ─┐
                                          ├─► one entry per video ─► popup
  page players, MSE ─► content scripts ───┘        │
                                                   ▼
                                     saver page: download, join, convert
```

- **Detection** (`src/background.js`, `src/lib/engine-*.js`) groups everything a page loads
  (playlists, quality variants, audio tracks, byte ranges and player buffers) into one entry
  per video, and drops previews, thumbnails, error pages and interface sounds.
- **Saving** (`src/stream-download.js`, `src/lib/mux-tracks.js`) downloads segments in parallel
  and joins video and audio with [Mediabunny](https://mediabunny.dev/), a JavaScript media
  library. Video is copied, never re-encoded. MP3 is encoded with LAME compiled to WebAssembly.
- **Capture** (`src/inject-hook.js`, `src/content.js`) keeps a copy of what a MediaSource player
  loads, for players that offer no file to download.

```
media-grabber/
├─ manifest.json            Extension manifest (Manifest V3)
├─ src/
│  ├─ background.js         Network observer, per-tab state, context menu
│  ├─ content.js            Page scanner, capture export
│  ├─ inject-hook.js        Player buffer capture (page context)
│  ├─ popup.*               Toolbar popup
│  ├─ stream-download.*     Saver page: streams, joining, MP3
│  ├─ recorder.*            Tab and microphone recorder
│  └─ lib/                  Detection engine, muxing, vendored Mediabunny
├─ tests/                   Unit and headless Chrome tests (not shipped)
└─ icons/, assets/          Icons and README images
```

## Responsible use

Use Media Grabber only for media you have the right to download, such as your own files,
public-domain or Creative Commons content, or media you are licensed to keep. Respect the terms
of service of the sites you visit and copyright law. Media Grabber does not bypass DRM or other
protection.

## Changelog

Release notes for every version are in [CHANGELOG.md](CHANGELOG.md).

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) and open an issue or
pull request.

## License

Released under the [GNU General Public License v3.0 or later](LICENSE). © Matily.

You may use, study, change and share Media Grabber. If you distribute it or a version
based on it, you must release your source code under the same license and keep the
attribution described in [NOTICE](NOTICE): "Based on Media Grabber by Matily".

Bundled third-party components keep their own licenses; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

<div align="center">

If Media Grabber is useful to you, please [leave a review on the Chrome Web Store](https://chromewebstore.google.com/detail/ddabljeecabankgggocbidpkhgiggjeo/reviews) and star the repository.

[![Star this repo](https://img.shields.io/github/stars/riponcm/media-grabber?style=for-the-badge&logo=github&color=4f46e5)](https://github.com/riponcm/media-grabber)

</div>
