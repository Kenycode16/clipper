# Local presentation dependencies

- `motion.js`: Motion 12.23.26, the official browser bundle from
  https://cdn.jsdelivr.net/npm/motion@12.23.26/dist/motion.js (MIT; see MOTION-LICENSE.md).
- `manrope-latin.woff2`: Manrope variable font, latin subset from Google Fonts
  (SIL Open Font License; see MANROPE-OFL.txt).

These assets are checked in deliberately. The editor needs no package install,
build step, external font service, or runtime CDN requests. Motion is used only
by `motion-ui.mjs`; media editing and export do not depend on it.
