import { Contact, log, Wechaty, WechatyBuilder, ScanStatus } from "wechaty";
import config from "config";
import PuppetPadlocal from "../src/puppet-padlocal.js";

// Historical live tests can send messages, change profiles, and delete contacts.
// They are excluded from the normal build and require an explicit manual opt-in.
if (process.env.RUN_LIVE_WECHAT_TESTS !== "1") {
  throw new Error("Live WeChat tests require RUN_LIVE_WECHAT_TESTS=1 and a reviewed test configuration");
}

export function createBot(): Wechaty {
  const token = process.env.WECHATY_PUPPET_PADLOCAL_TOKEN;
  const puppet = new PuppetPadlocal({
    token,
  });

  return WechatyBuilder.build({
    name: "TestBot",
    puppet,
  });
}

type PrepareBotFunc = (bot: Wechaty) => Promise<void>;

export async function prepareSingedOnBot(prepareBotFunc?: PrepareBotFunc): Promise<Wechaty> {
  const bot = createBot();

  bot.on("scan", (qrcode: string, status: ScanStatus) => {
    if (status === ScanStatus.Waiting && qrcode) {
      const qrcodeImageUrl = ["https://api.qrserver.com/v1/create-qr-code/?data=", encodeURIComponent(qrcode)].join("");
      log.info("TestBot", "onScan: %s(%s) - %s", ScanStatus[status], status, qrcodeImageUrl);
    } else {
      log.info("TestBot", "onScan: %s(%s)", ScanStatus[status], status);
    }
  });

  bot.on("login", (user: Contact) => {
    log.info("TestBot", "%s login", user);
  });

  bot.on("logout", (user, reason) => {
    log.info("TestBot", "%s logout, reason:%s", user, reason);
  });

  await bot.start();

  log.info("TestBot", "TestBot started.");

  await prepareBotFunc?.(bot);

  await bot.ready();

  log.info("TestBot", "TestBot ready.");

  return bot;
}
