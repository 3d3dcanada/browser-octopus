// Turns "ctrl+a Backspace Enter" into CDP Input.dispatchKeyEvent parameters. Pure, tested in tests/.

const NAMED = {
  enter: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], space: [' ', 'Space', 32, ' '],
  arrowup: ['ArrowUp', 'ArrowUp', 38], up: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40],
  down: ['ArrowDown', 'ArrowDown', 40], arrowleft: ['ArrowLeft', 'ArrowLeft', 37], left: ['ArrowLeft', 'ArrowLeft', 37],
  arrowright: ['ArrowRight', 'ArrowRight', 39], right: ['ArrowRight', 'ArrowRight', 39], home: ['Home', 'Home', 36],
  end: ['End', 'End', 35], pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34],
};
for (let i = 1; i <= 12; i++) NAMED['f' + i] = ['F' + i, 'F' + i, 111 + i];

const MODS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, super: 4, shift: 8 };

export function parseKeys(spec) {
  const presses = String(spec || '').trim().split(/\s+/).filter(Boolean);
  if (!presses.length) throw new Error('keys is empty');
  return presses.map(p => {
    const parts = p.split('+');
    const keyName = parts.pop();
    let modifiers = 0;
    for (const m of parts) {
      const bit = MODS[m.toLowerCase()];
      if (!bit) throw new Error(`Unknown modifier "${m}" in "${p}". Use ctrl, shift, alt or meta.`);
      modifiers |= bit;
    }
    const named = NAMED[keyName.toLowerCase()];
    if (named) {
      const [key, code, keyCode, text] = named;
      return { key, code, windowsVirtualKeyCode: keyCode, modifiers, text: modifiers & ~8 ? undefined : text };
    }
    if ([...keyName].length !== 1) throw new Error(`Unknown key "${keyName}". Use a single character or a name such as Enter, Tab, Escape, ArrowDown.`);
    const ch = keyName;
    const upper = ch.toUpperCase();
    const isLetter = /[a-z]/i.test(ch);
    const isDigit = /[0-9]/.test(ch);
    const code = isLetter ? 'Key' + upper : isDigit ? 'Digit' + ch : '';
    const keyCode = isLetter || isDigit ? upper.charCodeAt(0) : 0;
    const shifted = modifiers & 8 && isLetter ? upper : ch;
    // A chord with ctrl, alt or meta sends no text, so ctrl+a selects instead of typing "a".
    return { key: shifted, code, windowsVirtualKeyCode: keyCode, modifiers, text: modifiers & 7 ? undefined : shifted };
  });
}
