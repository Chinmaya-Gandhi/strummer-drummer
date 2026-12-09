# Credits

## Drum and percussion samples

**Versilian Community Sample Library (VCSL)** by Versilian Studios and contributors, released under
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (public domain).
https://github.com/sgossner/VCSL

Used for the snare, cross-stick, hi-hats, ride, crash, toms, claps, bongos, cajón, congas, shaker, tambourine,
cowbell and claves. `scripts/build-samples.mjs` downloads the original files, trims and level-matches them, and writes
the short one-shots in `public/samples/`. The kick drum is synthesised by the same script.

## MP3 encoding

**lamejs**, a JavaScript port of the LAME MP3 encoder, used through the
[`@breezystack/lamejs`](https://www.npmjs.com/package/@breezystack/lamejs) package. Licensed under the
[GNU Lesser General Public License v3.0](https://www.gnu.org/licenses/lgpl-3.0.html). It is bundled unmodified; its
source is available from the package and from https://github.com/zhuker/lamejs.

## Build tools

Vite, vite-plugin-pwa (Workbox), TypeScript and Vitest, all under the MIT license.

## Strummer Drummer

Everything else in this repository is released under the [MIT license](LICENSE).
