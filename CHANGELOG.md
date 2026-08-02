# Changelog

All notable changes to **Media Grabber** are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] — 2026-08-01

The streaming release: adaptive streams are now detected, listed by quality, and
saved without any external tooling.

### Added
- **Quality selection.** Stream manifests are parsed to list every rendition a site
  offers (1080p, 720p, and so on), ranked highest first, so an adaptive player's
  low-bitrate first choice is no longer what you end up downloading.
- **Direct HLS saving.** A **Save** action fetches every segment of an HLS stream and
  joins them into a single file — no re-encoding, no quality loss, no FFmpeg required.
  Master playlists automatically follow the best rendition, preferring one that already
  contains its own audio so the result is a single file.
- **Right-click downloads.** A context-menu entry lists the media found on the page,
  labelled with format and size, so files can be saved without opening the popup.
- **In-page stream detection.** A page-context hook observes `fetch`, `XHR` and
  `MediaSource` to find playlists and streamed media that never appear as a plain file.
- **Merge helper.** When a site delivers video and audio separately, a one-click action
  copies the exact FFmpeg command to combine them.
- **Format and size labels.** Each entry shows its container (MP4, WEBM, M4A, HLS, DASH)
  and real file size, recovered from `Content-Range` for chunked responses.

### Changed
- Media lists are ranked by resolution first, then size, so the best copy is always on top.
- Opaque CDN identifiers are replaced with readable names in the list.
- The re-scan button now reloads the page, which reliably re-triggers detection.

### Fixed
- Byte-ranged media (delivered as many partial requests) was being discarded entirely;
  the canonical full-file URL is now recovered and de-duplicated.
- Streaming segments and in-page blob entries no longer clutter the list with items that
  could never be downloaded.
- Downloads from URLs without a file extension are now saved with the correct one,
  derived from the content type.
- Exporting a captured stream no longer raises repeated "stream not found" dialogs when
  a page contains multiple frames.
- Captured video and audio tracks are exported together rather than producing a silent file.

## [1.0.2] — 2026-08-01

### Fixed
- Hid in-page blob and MediaSource entries that were listed but could never be downloaded.

## [1.0.1] — 2026-06-17

### Removed
- The unused `storage` permission, which had become redundant when recording moved to the
  side panel.

## [1.0.0] — 2026-06-09

First public release on the Chrome Web Store.

### Added
- Detection of audio and video through network responses and page elements.
- One-click downloads via the browser's own download manager.
- HLS and DASH playlist detection with a generated FFmpeg command.
- An audio recorder in a docked side panel capturing tab audio, microphone, or both mixed,
  with a live waveform, pause and resume, preview before saving, and WebM or WAV output.
- Per-tab badge showing how many items were found.
- Fully local operation: no accounts, no tracking, no external servers.

[1.2.0]: https://github.com/riponcm/media-grabber/releases/tag/v1.2.0
[1.0.2]: https://github.com/riponcm/media-grabber/releases/tag/v1.0.2
[1.0.1]: https://github.com/riponcm/media-grabber/releases/tag/v1.0.1
[1.0.0]: https://github.com/riponcm/media-grabber/releases/tag/v1.0.0
