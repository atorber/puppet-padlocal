# wechaty-puppet-padlocal

Wechaty Puppet 适配器，后端使用 `@agent-wechat/cli` 4.11.0 提供的
agent-wechat 原生 daemon。保留 npm 包名和 `PuppetPadlocal` 类名便于迁移；
原 PadLocal SDK 已移除，旧 PadLocal 服务的 token 和协议不适用于此实现。

## 安装与运行

需要 Node.js **>=24.16**，以及 agent-wechat 原生组件支持的系统和架构。
安装时会运行原生组件安装脚本，需要能够下载对应平台的二进制文件。

```sh
npm install wechaty wechaty-puppet wechaty-puppet-padlocal
```

```ts
import { WechatyBuilder } from "wechaty";
import PuppetPadlocal from "wechaty-puppet-padlocal";

const puppet = new PuppetPadlocal();
const bot = WechatyBuilder.build({ name: "AgentWechatBot", puppet });
bot.on("scan", (qrcode, status) => console.log({ qrcode, status }));
bot.on("message", message => console.log(message.toString()));
bot.on("error", console.error);
await bot.start();
```

`scan` 中的 `qrcode` 是可供二维码渲染器使用的扫码内容。Puppet 会下载并解码
登录二维码图片，再转换为 Wechaty 的 `scan` 事件。终端扫码的完整最小示例见
[examples/demo.ts](examples/demo.ts)，只接收并打印消息，不会自动回复或转发。

账号未登录时，默认（`login: "auto"`）对本机 daemon 直接运行 `wx auth login`：
远程 daemon、CLI 不可用，或显式设置 `login: "http"` 时改用 HTTP 登录；
`login: "cli"` 则始终使用 CLI。两种方式都通过 `scan` 事件给出二维码：Puppet 自行
下载并解码二维码图片，CLI 自身的显示被静默（不再只打印 PNG 路径），所以需要在
`scan` 事件里渲染二维码，例如用 `qrcode-terminal` 直接画在终端里。
程序退出（中断）时，本次启动的登录会被取消。

二维码过期、登录超时或手机上拒绝登录时，Puppet 会自动发起新的登录并显示新的二维码，
不限次数，直到扫码成功或程序退出。每次登录尝试都有独立的等待窗口（`timeoutMs`），
超时就换码重试。终端里会打印第几次尝试。
Wechaty 自身的启动超时不会中断这一过程：登录成功后仍会发出 `ready`。

在仓库中安装开发依赖后，可运行 `npm run demo`。

## 连接与认证

构造参数支持以下配置：

| 参数 | 默认值与行为 |
| --- | --- |
| `endpoint` | `http://localhost:6174`；也接受别名 `baseUrl` |
| `dataDir` | `$XDG_DATA_HOME/agent-wechat`，否则 `~/.local/share/agent-wechat` |
| `token` | 显式参数优先，其次兼容环境变量 `WECHATY_PUPPET_PADLOCAL_TOKEN`，最后读取 `dataDir/api-token` |
| `accountId` | 未指定时使用 daemon 返回的首个账号 |
| `autoStart` | `true`；连接本机 HTTP daemon 失败时尝试安装并启动，并在 Puppet 停止时自动关闭该服务 |
| `timeoutMs` | 每次登录尝试的等待上限以及后续 HTTP / 操作请求超时 `300000`（登录超时后自动换新码重试），单位毫秒 |
| `pollIntervalMs` | 登录状态轮询间隔 `1000`，事件与操作轮询间隔 `500`，单位毫秒 |
| `login` | `auto`；账号未登录时本机用 `wx auth login`，其余情况用 HTTP 登录，两者都发出 `scan` 事件。也可设为 `cli` 或 `http` |

```ts
const puppet = new PuppetPadlocal({
  endpoint: "http://localhost:6174",
  dataDir: "/absolute/path/to/agent-wechat-data",
  // token: "your-agent-wechat-api-token",
  // accountId: "an-existing-account-id",
});
```

首次启动本机 daemon 时，认证文件可能由 daemon 创建，Puppet 会在启动后读取。
远程 endpoint 不会触发本机 daemon 自动启动，需要自行启动远端服务并提供可用 token。
不要将 token 提交到代码仓库或打印到日志。

`bot.stop()`（或收到 `SIGINT` / `SIGTERM` 优雅退出）会停止该 Puppet 的连接和事件订阅；
如果本机 daemon 是本次启动时由 Puppet 自动拉起的，会一并关闭该 daemon（不会退出微信登录状态）；
如果启动时 `wx` daemon 已经在运行，则不会关闭它。
这与主动 `logout()` 的账号退出操作不同。多个账号不会合并为同一个 Wechaty 身份；
需要选择特定账号时传入 `accountId`。

## 能力与边界

此版本按 agent-wechat 可用接口映射 Wechaty Puppet 方法，覆盖登录状态、联系人和群
查询、消息载荷及发送、媒体获取等适配路径。具体方法仍受 daemon 版本、微信账号权限、
消息类型和原始事件字段限制，不保证原 PadLocal 或 Wechaty 全量接口兼容。

- 自身二维码和群二维码可读取：优先使用 daemon 返回的二维码原始内容，图片为 PNG 时在
  Puppet 侧解码；其它图片格式且没有原始内容时明确报错。
- 位置消息读取（`messageLocation`）与会话已读标记（`conversationReadMark`）可用；发送位置
  与标记未读没有对应后端接口，会明确报错。
- 小程序收发、位置发送、标记未读、群邀请处理、表情文件发送、手机号搜索、修改他人头像、联系人
  公司备注/描述/电话、朋友圈/Post 与 Tap 接口没有对应后端 API；这些方法会明确报错，不会静默降级。
- 单条事件处理失败（例如消息已被删除）会触发 `error` 事件并继续后续事件，不会中断订阅。
- `room-join`、`room-leave`、`room-topic` 事件目前不会发出；收到 `group.updated` 时仅刷新群及
  群成员缓存。
- `message.toRecalled()` 无法还原被撤回的原消息内容，因为 `agent-wechat` 会原地替换撤回记录。
- 未知消息类型、媒体变体、引用及转发语义不应视为完整保真；请按实际业务逐项验证。
- 本项目只实现 Puppet 侧适配，不修改 agent-wechat daemon 后端。

## 开发与验证

```sh
npm install
npm run build
npm run test:unit
```

正常 TypeScript 构建只包含源码和 `tests/agent/` 下的隔离测试；后者应使用模拟 HTTP
服务验证适配契约，不登录真实微信。构建或模拟测试通过不等于实机能力已验证。
扫码登录、真实消息及媒体收发、断线恢复、账号权限与完整群事件仍需人工实机验收。

`tests/wechaty-*.test.ts` 为保留的历史真实微信集成测试，未纳入正常构建。
它们包含发送、撤回、修改资料、联系人删除等写操作，部分断言还反映旧 SDK 的能力，
不能用作当前全量兼容的证明。只有人工检查测试代码与本地测试配置后，才可显式设置
`RUN_LIVE_WECHAT_TESTS=1`，再手动选择需要的测试执行；不要在 CI 或默认测试中运行。
共享测试初始化代码会拒绝未设置此开关的执行。

## License

Apache-2.0
