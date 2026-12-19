import type * as PUPPET from "wechaty-puppet";

const runningPuppets: PUPPET.Puppet[] = [];
const signals: Array<"SIGINT" | "SIGTERM"> = [ "SIGINT", "SIGTERM" ];
let installed = false;
type SignalHandler = () => void;
const handlers = new Map<"SIGINT" | "SIGTERM", SignalHandler>();

function uninstallHandlers(): void {
  if (!installed) return;
  for (const [ signal, handler ] of handlers) {
    process.removeListener(signal, handler);
  }
  handlers.clear();
  installed = false;
}

function installHandlers(): void {
  if (installed) return;
  installed = true;
  for (const signal of signals) {
    // Do not attach a fallback handler when the host app already owns this signal (including process.once).
    if (process.listenerCount(signal) > 0) continue;
    const handler = () => {
      if (process.listenerCount(signal) > 1 || runningPuppets.some(puppet => puppet.state.inactive())) return;
      const puppets = runningPuppets.slice();
      uninstallHandlers();
      void Promise.allSettled(puppets.map(puppet => puppet.stop())).finally(() => {
        process.kill(process.pid, signal);
      });
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
}

export function addRunningPuppet(puppet: PUPPET.Puppet): void {
  if (runningPuppets.includes(puppet)) return;
  runningPuppets.push(puppet);
  if (runningPuppets.length === 1) installHandlers();
}

export function removeRunningPuppet(puppet: PUPPET.Puppet): void {
  const puppetIndex = runningPuppets.indexOf(puppet);
  if (puppetIndex !== -1) runningPuppets.splice(puppetIndex, 1);
  if (runningPuppets.length === 0) uninstallHandlers();
}
