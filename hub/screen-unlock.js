// Types a PC's PIN on its lock screen, through TailRemote's hidden text field. Phones load it with screen-phone.js, and
// build.sh copies it into Fleet.app, which strips the exports. So it imports nothing.

const BLANK = '\u200b'; // TailRemote keeps this in its field
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function press(inputType) {
  document.getElementById('softKeyboard').dispatchEvent(new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true }));
}

/** Waits for the picture, since typing before it is lost. False when it doesn't come. */
export async function pictureReady(timeoutMs = 20_000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await wait(200)) {
    if (document.getElementById('screen')?.videoWidth && document.getElementById('connection')?.hidden && document.getElementById('softKeyboard')) return true;
  }
  return false;
}

/** The first key only lifts the clock away from the PIN box. The rest empty the box. */
export async function typePin(pin) {
  press('deleteContentBackward');
  await wait(1500);
  for (let i = 0; i < 12; i += 1) press('deleteContentBackward');
  await wait(200);
  const field = document.getElementById('softKeyboard');
  field.value = BLANK + pin;
  const typed = new InputEvent('input', { inputType: 'insertText', bubbles: true });
  typed.fleetSecret = true; // keeps it out of the line that shows what you typed
  field.dispatchEvent(typed);
  field.value = BLANK;
}

/** Windows takes a PIN of digits by itself. A password needs this. */
export function pressEnter() {
  press('insertLineBreak');
}
