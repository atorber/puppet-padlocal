import { log, ScanStatus, WechatyBuilder } from "wechaty";
import QRCode from "qrcode-terminal";
import PuppetPadlocal from "../src/puppet-padlocal.js";

// A minimal receive-only demo. The Puppet starts a local daemon if needed.
// Token falls back to WECHATY_PUPPET_PADLOCAL_TOKEN, then dataDir/api-token.
const puppet = new PuppetPadlocal();
const bot = WechatyBuilder.build({ name: "AgentWechatDemo", puppet });

bot
  .on("scan", (qrcode, status) => {
    log.info("Demo", `scan: ${ScanStatus[status]}`);
    if (qrcode && status === ScanStatus.Waiting) {
      QRCode.generate(qrcode, { small: true });
    }
  })
  .on("login", user => log.info("Demo", `login: ${user}`))
  .on("logout", (user, reason) => log.info("Demo", `logout: ${user}, ${reason}`))
  .on("message", message => log.info("Demo", message.toString()))
  .on("error", error => log.error("Demo", error));

// Stop detaches this Puppet and stops the local daemon only if this process auto-started it.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void bot.stop().then(() => process.exit(0), error => {
      console.error(error);
      process.exit(1);
    });
  });
}

bot.start().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
