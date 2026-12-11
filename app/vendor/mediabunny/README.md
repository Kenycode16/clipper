# Mediabunny

`mediabunny.min.mjs` and the `mediabunny-aac-encoder` module and worker are version 1.66.5 from [Mediabunny](https://www.npmjs.com/package/mediabunny/v/1.66.5) and its [AAC encoder extension](https://www.npmjs.com/package/@mediabunny/aac-encoder/v/1.66.5). The AAC module's bare `mediabunny` import is replaced with a relative path for this static app.

See [upstream source and build instructions](https://github.com/Vanilagy/mediabunny/tree/v1.66.5), [MPL-2.0](LICENSE), and the [license notice for FFmpeg used within the AAC extension](ffmpeg/LICENSE.md). The core bundle is shared by scanning, transcription and export. The AAC extension is loaded only during export and runs in a same-origin worker rather than a blob URL.

The AAC extension bundles an LGPL-2.1-or-later build of [FFmpeg source at `60a2818`](https://github.com/FFmpeg/FFmpeg/tree/60a2818f76dcd1fee3155b1791304af104a0fc1b). See the extension's [build instructions and provenance](https://www.npmjs.com/package/@mediabunny/aac-encoder/v/1.66.5) and [LGPL-2.1](ffmpeg/COPYING.LGPL-2.1).
