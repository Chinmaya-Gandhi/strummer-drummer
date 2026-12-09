import './styles/main.css';
import { registerSW } from 'virtual:pwa-register';
import { JamController } from './app/controller';
import { loadSettings } from './settings';
import { startApp } from './ui/app';

const jam = new JamController(loadSettings());
startApp(jam);

// Works offline after the first visit. A new version is applied only between
// jams, never in the middle of one.
let updateReady = false;
const updateSW = registerSW({
  onNeedRefresh() {
    updateReady = true;
    applyUpdate();
  },
});
function applyUpdate() {
  const dialogOpen = !!document.querySelector('dialog[open]');
  if (updateReady && jam.state === 'idle' && !dialogOpen) void updateSW(true);
}
const onState = jam.onState;
jam.onState = (s) => {
  onState(s);
  if (s === 'idle') applyUpdate();
};

// Handy for debugging and the end-to-end test.
(window as unknown as { jam: JamController }).jam = jam;
