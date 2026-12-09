# Strummer Drummer

**Play guitar. A drummer joins in.**

A free web app that listens to your guitar through the microphone, finds your tempo and your “1”, and plays along in real time: drum kit, bongos or cajón, with shaker, tambourine, congas and bells layered in when the music lifts. Record the jam and download it as MP3 or WAV, as one mix or as separate guitar and drum tracks.

**▶ Open it: https://chinmaya-gandhi.github.io/strummer-drummer/**

No sign-up, no install, no server: everything happens in your browser and your audio never leaves your device. It works on phones and laptops, and offline after the first visit (you can add it to your home screen).

## How to use it

1. Tap **Start jamming** and allow the microphone.
2. Get ready while it counts you in (a tick on 3, 2 and 1), then start playing a steady rhythm on the higher beep. After about 4–6 seconds the drummer locks on and comes in on your next “1” with a short fill. **Cancel** calls the count-in off, and **Settings** can turn it off.
3. Play on. The drummer follows your tempo, plays harder when you dig in, adds fills at the end of phrases, and wraps up the song when you stop. Start again and it rejoins.
4. Tap **Stop & listen back** to play the recording on the page and download it.

While you play you can change the style, the instrument and the energy, nudge the tempo, switch to half or double time, tap the tempo, move the “1”, or have it listen again.

**Tips**
- Wired headphones give the cleanest recording. On speakers, keep the phone a metre or two from the guitar.
- If the drums feel late (common with Bluetooth), open **Settings → Timing** and tap **Measure with speaker**, or move the slider.

## Styles

Pop, Rock, Ballad, Folk / Acoustic, Country, Funk, Reggae (one drop), Blues Shuffle, 6/8 Ballad, Waltz (3/4), Bossa Nova, Latin (son), Lo-fi Hip-hop, Disco, Keherwa (8 beats) and Dadra (6 beats). **Auto** picks one from your tempo, meter and strumming feel.

## How it works

- **Listening:** an AudioWorklet streams the microphone to a Web Worker that computes spectral flux, a low-band (bass string) signal, tonal energy and chroma, and picks strums with an adaptive threshold.
- **Tempo and “1”:** an autocorrelation tempo estimate with a prior around 118 BPM; a comb-filter beat phase fitted by weighted least squares; the meter (3 or 4) and the downbeat from bass notes and chord changes.
- **Feel and style:** straight or swung 8ths, triplets, 16ths, off-beat accents and choppiness pick the style.
- **Drummer:** pattern grids with three energy levels, fills every four or eight bars, a crash after fills, a pickup fill on entry, endings, humanised timing and velocity, and hand-drum parts translated from the kit part.
- **Timing:** drums are scheduled ahead with Web Audio so they are *heard* on your beat, after allowing for the speaker-to-microphone delay. The recording puts the drums exactly where you heard them.
- **Count-in:** the beat finder starts listening just after the last beep, so the beep is never taken for a strum or for your “1”. That beep is pitched above the guitar's band (100 Hz – 2 kHz); a chord still ringing in that band just after it means you came in on the beep, and that strum becomes the start of the song. Nothing before the beep is recorded.
- **Recording:** a worker mixes, limits and encodes as you play (MP3 via lamejs, or 16-bit WAV).

## Run it yourself

```sh
npm install
npm run dev        # local dev server
npm test           # unit tests (tempo tracking, drummer, recorder)
npm run build      # production build in dist/
npm run e2e        # end-to-end jam in Edge/Chrome with a fake microphone
```

`npm run samples` rebuilds the drum samples from the Versilian Community Sample Library. Pushing to `main` deploys to GitHub Pages.

## Credits and license

Code: [MIT](LICENSE). Drum and percussion samples: Versilian Community Sample Library (CC0). MP3 encoding: lamejs (LGPL-3.0). Details in [CREDITS.md](CREDITS.md).
