// The dropped-press stress loop: scroll, then click by ref, N times, in the end-to-end run's
// throwaway browser. Run without the desktop display:
//   env -u DISPLAY -u XAUTHORITY -u WAYLAND_DISPLAY node e2e/stress-press.mjs [N]
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const run = fileURLToPath(new URL('./run.mjs', import.meta.url));
const r = spawnSync(process.execPath, [run, '--only', '^stress', '--stress', process.argv[2] || '300'], { stdio: 'inherit' });
process.exit(r.status ?? 1);
