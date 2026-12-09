# Strummer Drummer

**Play, sing or hum. A drummer joins in.**

A free web app that listens to you through the microphone (a strummed guitar, your voice, humming, whistling, piano, flute or any other instrument), finds your tempo, style and “1”, and plays along in real time: drum kit, bongos or cajón, with shaker, tambourine, congas and bells layered in when the music lifts. Record the jam and download it as MP3 or WAV, as one mix or as separate tracks for you and the drums.

**▶ Open it: https://chinmaya-gandhi.github.io/strummer-drummer/**

No sign-up, no install, no server: everything happens in your browser and your audio never leaves your device. It works on phones and laptops, and offline after the first visit (you can add it to your home screen).

## How to use it

1. Tap **Start jamming** and allow the microphone.
2. Get ready while it counts you in (a tick on 3, 2 and 1), then start playing, singing or humming at a steady pace on the higher beep. After about 4–6 seconds the drummer locks on and comes in on your next “1” with a short fill. **Cancel** calls the count-in off, and **Settings** can turn it off.
3. Play on. The drummer follows your tempo, plays harder when you dig in, and adds fills at the end of phrases. When you stop, a red line shows the drums are about to stop: play again before it runs out and they carry on; otherwise they end the song with one last hit and wait for you to start again.
4. **Pause** stops the drums and the recording; **Resume** counts one bar of clicks and brings both back in on “1”. **End in 1, 2 or 4 bars** lifts the groove, builds up and finishes on one big hit, then plays the jam back (tap it again to carry on instead).
5. Tap **Stop & listen back** any time to play the recording on the page and download it.

While you play you can change the style, the instrument and the energy, change the tempo with − and + (hold them to keep going, in tens after a moment), switch to half or double time, move the “1”, or have it listen again. **Tap tempo**: tap four times on the beat (the button, the orb while it listens, the drum grid while it plays, or the T key) and the drums take that tempo and that beat; while listening, your first tap is the “1”.

Keys on a computer: Space pauses and resumes, Esc stops, T taps, and 1, 2 and 4 end the song in that many bars.

**Tips**
- Wired headphones give the cleanest recording. On speakers, keep the phone a metre or two from your instrument.
- If the drums feel late (common with Bluetooth), open **Settings → Timing** and tap **Measure with speaker**, or move the slider.

## Styles

Pop, Rock, Ballad, Folk / Acoustic, Country, Funk, Reggae (one drop), Blues Shuffle, 6/8 Ballad, Waltz (3/4), Bossa Nova, Latin (son), Lo-fi Hip-hop, Disco, Keherwa (8 beats) and Dadra (6 beats). **Auto** picks one from your tempo, meter and feel.

## How it works

- **Listening:** an AudioWorklet streams the microphone to a Web Worker that computes spectral flux, a low-band (bass string) signal, tonal energy and chroma, and picks strums with an adaptive threshold.
- **Voices and tunes:** humming and legato singing barely change the spectrum's shape, so a pitch tracker (subharmonic summation) and a level tracker also find where notes start: a change of pitch or a rise in loudness. When most of what it hears is one clear pitch at a time, those notes join the tempo search, the bass-string cues are dropped, and the style is picked for a tune.
- **Tempo and “1”:** an autocorrelation tempo estimate with a prior around 118 BPM; a comb-filter beat phase fitted by weighted least squares; the meter (3 or 4) and the downbeat from bass notes and chord changes.
- **Feel and style:** straight or swung 8ths, triplets, 16ths, off-beat accents and choppiness pick the style.
- **Drummer:** pattern grids with three energy levels, fills every four or eight bars, a crash after fills, a pickup fill on entry, endings and big finishes (a lift, a whole-bar build-up and one big hit), humanised timing and velocity, and hand-drum parts translated from the kit part.
- **Timing:** drums are scheduled ahead with Web Audio so they are *heard* on your beat, after allowing for the speaker-to-microphone delay. The recording puts the drums exactly where you heard them.
- **Count-in:** the beat finder starts listening just after the last beep, so the beep is never taken for a strum or for your “1”. That beep is pitched above the guitar's band (100 Hz – 2 kHz); a chord still ringing in that band just after it means you came in on the beep, and that strum becomes the start of the song. Nothing before the beep is recorded.
- **Recording:** a worker mixes, limits and encodes as you play (MP3 via lamejs, or 16-bit WAV). A pause is cut out with a short fade either side.

## Run it yourself

```sh
npm install
npm run dev        # local dev server
npm test           # unit tests (tempo tracking for strums and tunes, drummer, recorder)
npm run build      # production build in dist/
npm run e2e        # end-to-end jam in Edge/Chrome with a fake microphone
```

`npm run samples` rebuilds the drum samples from the Versilian Community Sample Library. Every push is built and tested; pushing to `main` also deploys to GitHub Pages.

## Credits and license

Code: [MIT](LICENSE). Drum and percussion samples: Versilian Community Sample Library (CC0). MP3 encoding: lamejs (LGPL-3.0). Details in [CREDITS.md](CREDITS.md).
