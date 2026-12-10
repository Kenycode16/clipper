# Animation runtime

`gsap.min.js` is the GSAP **3.13.0** browser distribution from
https://cdn.jsdelivr.net/npm/gsap@3.13.0/dist/gsap.min.js.

Source: https://github.com/greensock/GSAP/tree/3.13.0
License: https://gsap.com/standard-license/

The studio serves this runtime locally. Animation is progressive enhancement:
the editor works without it and respects the system's reduced-motion preference.
Fonts are also served locally; their SIL Open Font Licenses are in `../fonts/`.

## Incremental media scanning

The unmodified `mediabunny.min.mjs` is from the Mediabunny 1.66.5 [npm distribution](https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.5.tgz). Its [source code](https://github.com/Vanilagy/mediabunny/tree/52ca0157194bad6ae3f2a4238cf7cffaa7b8449a) is available under [MPL 2.0](LICENSE). The app serves the bundle locally so scanning requires no third-party requests or build step.

## VOD streaming

`hls/hls.light.min.js` is the unmodified hls.js **1.6.19** light build from the [npm distribution](https://registry.npmjs.org/hls.js/-/hls.js-1.6.19.tgz), available under the Apache 2.0 [license](hls/LICENSE). Studio loads it only when a VOD is opened and runs it without a worker so the page's CSP stays unchanged.
