// The entrypoint SoundBase spawns: the template's main.js (kept unchanged),
// plus giving every analyzer back when SoundBase stops the plugin on Windows.
//
// To stop a plugin SoundBase closes its event stream, sends DELETE /devices
// and waits up to 2 s for it, then signals the process. The shell answers the
// DELETE by closing only devices added by hand. One found through the plugin
// settings is closed on SIGTERM, which Windows doesn't have: there the process
// is killed outright (taskkill /f) and the analyzer would stay in single sweep
// with SoundBase's settings. So close those on the DELETE too.

import running from './main.js';

// The event stream closing and the DELETE arrive on separate connections, in
// either order. Short, because it comes out of the 2 s.
const STREAM_CLOSE_WAIT_MS = 300;

/**
 * A DELETE /devices with the event stream still open is a project switch, not
 * a stop, and leaves discovered devices alone as the contract says.
 */
export function closeAllOnHostStop({ registry, events }) {
  const removeHostAdded = registry.removeHostAdded.bind(registry);

  const closeDiscovered = async () => {
    const deadline = Date.now() + STREAM_CLOSE_WAIT_MS;
    while (events.size > 0) {
      if (Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const discovered = registry.list().filter((d) => d.discovered);
    await Promise.all(discovered.map((d) => registry.remove(d.id)));
  };

  registry.removeHostAdded = async () => {
    await Promise.all([removeHostAdded(), closeDiscovered()]);
  };
}

closeAllOnHostStop(await running);
