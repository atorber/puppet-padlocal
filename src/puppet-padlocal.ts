import { randomUUID } from "node:crypto";
import * as PUPPET from "wechaty-puppet";
import { FileBox, type FileBoxInterface } from "file-box";
import { AgentApiError, AgentClient } from "./agent/client.js";
import { bootstrapAgent, decodeQrCode, validateBootstrapOptions, type AgentLoginMode } from "./agent/bootstrap.js";
import { buildTextSend, isGroupId, mapContact, mapFriendship, mapLocation, mapMessage, mapRoom, mapRoomMember, unsupported } from "./agent/mappers.js";
import { messageMedia } from "./agent/media.js";
import type {
  MediaJob, NativeContact, NativeContactLabel, NativeContactLabelList, NativeContactRequest,
  NativeContactSearch, NativeEvent, NativeGroup, NativeGroupMember, NativeGroupMemberLookup,
  NativeMessage, NativeOperation, NativeSendIntent, NativeThread, MessageForwardResult, NativeKnownEvent,
} from "./agent/types.js";
import { addRunningPuppet, removeRunningPuppet } from "./cleanup.js";
import { packageJson } from "./package-json.js";

const NAME = packageJson.name || "wechaty-puppet-padlocal";
const VERSION = packageJson.version || "0.0.0";

function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function safeFilename(name: string): string {
  const cleaned = Array.from(name.replace(/[/\\]+/g, "_"))
    .filter(ch => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)
    .join("")
    .trim();
  return (cleaned || "attachment").slice(0, 255);
}

function detectMediaType(file: FileBoxInterface, bytes: Buffer): string {
  const declared = file.mediaType.split(";")[0]?.trim().toLowerCase();
  if (declared && declared !== "application/unknown" && declared !== "application/octet-stream") {
    return declared;
  }
  if (file.name.includes(".")) {
    const ext = file.name.toLowerCase().split(".").pop();
    switch (ext) {
      case "silk": case "slk": return "audio/silk";
      case "jpg": case "jpeg": return "image/jpeg";
      case "png": return "image/png";
      case "gif": return "image/gif";
      case "webp": return "image/webp";
      case "mp4": return "video/mp4";
      case "mp3": return "audio/mpeg";
      case "ogg": return "audio/ogg";
      default: break;
    }
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([ 137, 80, 78, 71, 13, 10, 26, 10 ]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.length >= 9 && bytes.subarray(0, 9).toString("ascii") === "#!SILK_V3") return "audio/silk";
  if (bytes.length >= 10 && bytes[0] === 0x02 && bytes.subarray(1, 10).toString("ascii") === "#!SILK_V3") return "audio/silk";
  if (bytes.length >= 8 && bytes.subarray(4, 8).toString("ascii") === "ftyp") return "video/mp4";
  return "application/octet-stream";
}

export type PuppetPadlocalOptions = PUPPET.PuppetOptions & {
  /** Base URL of a running agent-wechat daemon. Defaults to http://localhost:6174. */
  endpoint?: string;
  baseUrl?: string;
  dataDir?: string;
  accountId?: string;
  autoStart?: boolean;
  /** How long one startup or login attempt may wait. Defaults to 300000 ms; an expired login gets a new QR code. */
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** How an unauthenticated account signs in: "auto" (default), "cli" or "http". */
  login?: AgentLoginMode;
};

/** Wechaty adapter for the account-scoped agent-wechat native HTTP API. */
class PuppetPadlocal extends PUPPET.Puppet {

  public static override readonly VERSION = VERSION;
  public static log = PUPPET.log;
  private _client?: AgentClient;
  private bootstrapRunner: typeof bootstrapAgent = bootstrapAgent;
  private stopManagedDaemon?: () => Promise<void>;
  private controller?: AbortController;
  private startup?: Promise<void>;
  private eventLoop?: Promise<void>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private readonly messages = new Map<string, NativeMessage>();
  private readonly discoveries = new Map<string, NativeContactSearch>();
  private readonly emittedMessages = new Set<string>();
  private readonly friendshipVersions = new Map<string, string>();
  private readonly roomMemberNames = new Map<string, string>();
  private readonly contactFallbacks = new Map<string, NativeContact>();

  constructor(public override options: PuppetPadlocalOptions = {}) { super(options); }
  public override name(): string { return NAME; }
  public override version(): string { return VERSION; }
  public get client(): AgentClient | undefined { return this._client; }
  private api(): AgentClient {
    if (!this._client) throw new Error("agent-wechat: Puppet is not started");
    return this._client;
  }

  private resource(path: string): string { return this.api().path(path); }
  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private async stopAutoStartedDaemon(): Promise<void> {
    const stop = this.stopManagedDaemon;
    this.stopManagedDaemon = undefined;
    if (!stop) return;
    try {
      await stop();
    } catch (error) {
      PUPPET.log.warn("PuppetPadlocal", "Failed to stop auto-started agent-wechat daemon: %s", error instanceof Error ? error.message : String(error));
    }
  }

  private clearRoomMemberNames(roomId: string): void {
    const prefix = `${roomId}\0`;
    for (const key of this.roomMemberNames.keys()) {
      if (key.startsWith(prefix)) this.roomMemberNames.delete(key);
    }
  }

  private async handleSessionLoggedOut(reason: string): Promise<void> {
    this.stopHeartbeat();
    if (this.isLoggedIn) await super.logout(reason);
    this.controller?.abort();
  }

  private async mutate(path: string, method: string, body?: unknown, keyed = false): Promise<NativeOperation> {
    const api = this.api();
    const operation = await api.waitOperation(await api.request<NativeOperation>(api.path(path), { body, method, ...(keyed ? { key: randomUUID() } : {}) }));
    if (operation.kind === "group_mutation" && operation.result && typeof operation.result === "object") {
      const result = operation.result as { memberOutcome?: string; unconfirmedMembers?: unknown[] };
      if ((result.memberOutcome !== undefined && result.memberOutcome !== "accepted") || result.unconfirmedMembers?.length) {
        const error = new Error(`agent-wechat: group operation ${operation.id} has unconfirmed members`);
        Object.assign(error, { operation });
        throw error;
      }
    }
    return operation;
  }

  private async runStartup(controller: AbortController): Promise<void> {
    try {
      const result = await this.bootstrapRunner(this.options, {
        onScan: scan => {
          const status = { cancelled: PUPPET.types.ScanStatus.Cancel, confirmed: PUPPET.types.ScanStatus.Confirmed, scanned: PUPPET.types.ScanStatus.Scanned, timeout: PUPPET.types.ScanStatus.Timeout, waiting: PUPPET.types.ScanStatus.Waiting }[scan.status];
          this.emit("scan", { qrcode: scan.qrcode, status });
        },
      }, controller.signal);
      this.stopManagedDaemon = result.stopDaemon;
      if (controller.signal.aborted) {
        await this.stopAutoStartedDaemon();
        return;
      }
      this._client = new AgentClient({ accountId: result.accountId, baseUrl: result.baseUrl, pollIntervalMs: this.options.pollIntervalMs, signal: controller.signal, timeoutMs: this.options.timeoutMs, token: result.token });
      const username = result.account.ownUsername;
      if (!username) throw new Error("agent-wechat: authenticated account has no ownUsername");
      super.login(username);
      this.eventLoop = this.consumeEvents(result.eventCursor, controller.signal).catch(error => {
        if (!controller.signal.aborted) this.emit("error", { data: error instanceof Error ? error.message : String(error) });
      }).finally(() => {
        this.stopHeartbeat();
      });
      this.emit("ready", { data: "agent-wechat ready" });
    } catch (error) {
      this.stopHeartbeat();
      await this.stopAutoStartedDaemon();
      if (!controller.signal.aborted) {
        this._client = undefined;
        this.emit("error", { data: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  public async onStart(): Promise<void> {
    validateBootstrapOptions(this.options);
    const controller = new AbortController();
    this.controller = controller;
    addRunningPuppet(this);
    this.heartbeat = setInterval(() => this.emit("heartbeat", { data: "agent-wechat" }), 15_000);
    this.heartbeat.unref();
    this.startup = this.runStartup(controller);
  }

  public async onStop(): Promise<void> {
    this.controller?.abort();
    this.stopHeartbeat();
    await this.startup;
    this.startup = undefined;
    await this.eventLoop;
    this.eventLoop = undefined;
    await this.stopAutoStartedDaemon();
    this.controller = undefined;
    this._client = undefined;
    this.__currentUserId = undefined;
    this.messages.clear();
    this.discoveries.clear();
    this.emittedMessages.clear();
    this.friendshipVersions.clear();
    this.roomMemberNames.clear();
    this.contactFallbacks.clear();
    removeRunningPuppet(this);
  }

  override dirtyPayload(type: PUPPET.types.Payload, id: string): void {
    if (this.controller?.signal.aborted) return;
    // Wechaty handles Payload.RoomMember dirty events as Payload.Contact lookups, which 404 for @chatroom IDs.
    if (type === PUPPET.types.Payload.RoomMember) {
      this.cache.roomMember.delete(id);
      this.clearRoomMemberNames(id);
      return;
    }
    super.dirtyPayload(type, id);
  }

  override async roomMemberPayloadDirty(id: string): Promise<void> {
    this.cache.roomMember.delete(id);
    this.clearRoomMemberNames(id);
  }

  override async logout(reason = "logout by self"): Promise<void> {
    await this.mutate("logout", "POST", undefined, true);
    await this.handleSessionLoggedOut(reason);
  }

  override ding(data?: string): void {
    void this.api().get("v1/status").then(() => this.emit("dong", { data: data ?? "agent-wechat reachable" })).catch(error => {
      if (!this.controller?.signal.aborted) this.emit("error", { data: String(error) });
    });
  }

  override async contactList(): Promise<string[]> { return (await this.api().all<NativeContact>(this.resource("contacts"))).map(item => item.id); }
  override async contactRawPayload(id: string): Promise<NativeContact> {
    const discovery = this.discoveries.get(id);
    if (discovery) {
      if (discovery.expiresAt > Date.now() / 1000) {
        return { addedAt: null, alias: null, displayName: discovery.displayName, gender: null, id, labels: [], nickname: discovery.displayName, region: null, relation: "unknown", remark: null, signature: null, source: null, username: id };
      }
      this.discoveries.delete(id);
    }
    try {
      return await this.api().get(this.resource(`contacts/${encodeURIComponent(id)}`));
    } catch (error) {
      if (error instanceof AgentApiError && error.status === 404) {
        const fallback = this.contactFallbacks.get(id);
        if (fallback) return fallback;
      }
      throw error;
    }
  }

  override async contactRawPayloadParser(raw: NativeContact): Promise<PUPPET.payloads.Contact> { return mapContact(raw); }
  override contactAlias(id: string): Promise<string>;
  override contactAlias(id: string, alias: string | null): Promise<void>;
  override async contactAlias(id: string, alias?: string | null): Promise<string | void> {
    const raw = await this.contactRawPayload(id);
    if (alias === undefined) return raw.remark ?? "";
    if (!raw.privacyVersion) throw new Error("agent-wechat: contact version unavailable; refresh contact before editing");
    await this.mutate(`contacts/${encodeURIComponent(id)}`, "PATCH", { expectedVersion: raw.privacyVersion, remark: alias ?? "" });
    this.dirtyPayload(PUPPET.types.Payload.Contact, id);
  }

  override contactAvatar(id: string): Promise<FileBoxInterface>;
  override contactAvatar(id: string, file: FileBoxInterface): Promise<void>;
  override async contactAvatar(id: string, file?: FileBoxInterface): Promise<FileBoxInterface | void> {
    if (file) {
      if (id !== this.currentUserId) return unsupported("setting another contact's avatar");
      const bytes = await file.toBuffer();
      await this.api().putBytes(this.resource("profile/avatar"), bytes, detectMediaType(file, bytes));
      this.dirtyPayload(PUPPET.types.Payload.Contact, id);
      return;
    }
    const route = this.resource(id === this.currentUserId ? "profile/avatar" : `avatars/${encodeURIComponent(id)}`);
    let bytes: Buffer;
    try { bytes = await this.api().bytes(route); } catch (error) {
      if (!(error instanceof AgentApiError) || error.status !== 404 || id === this.currentUserId) throw error;
      await this.mutate(`avatars/${encodeURIComponent(id)}/refresh`, "POST", {});
      bytes = await this.api().bytes(route);
    }
    return FileBox.fromBuffer(bytes, `avatar-${encodeURIComponent(id)}.jpg`);
  }

  override async contactSelfName(nickname: string): Promise<void> { await this.api().request(this.resource("profile"), { body: { nickname }, method: "PATCH" }); this.dirtyPayload(PUPPET.types.Payload.Contact, this.currentUserId); }
  override async contactSelfSignature(signature: string): Promise<void> { await this.api().request(this.resource("profile"), { body: { signature }, method: "PATCH" }); this.dirtyPayload(PUPPET.types.Payload.Contact, this.currentUserId); }
  private async qrCode(resource: string): Promise<string> {
    const result = await this.api().qrCode(this.resource(resource));
    if (result.url) return result.url;
    if (result.contentType.split(";")[0] !== "image/png") return unsupported(`decoding ${result.contentType} QR images without a QR URL`);
    return decodeQrCode(result.bytes);
  }

  override async contactSelfQRCode(): Promise<string> { return this.qrCode("profile/qr-code"); }
  override async contactCorporationRemark(_id: string, _remark: string | null): Promise<void> { unsupported("contact corporation remark"); }
  override async contactDescription(_id: string, _description: string | null): Promise<void> { unsupported("contact description"); }
  override async contactPhone(_id: string, _phones: string[]): Promise<void> { unsupported("contact phone editing"); }
  public async contactDelete(id: string): Promise<void> { await this.mutate(`contacts/${encodeURIComponent(id)}`, "DELETE"); this.dirtyPayload(PUPPET.types.Payload.Contact, id); }
  public async syncContact(): Promise<void> { await this.mutate("contact-sync", "POST", {}); }

  private async labels(): Promise<NativeContactLabel[]> { return (await this.api().get<NativeContactLabelList>(this.resource("contact-labels"))).items; }
  override async tagContactList(id?: string): Promise<string[]> { return id === undefined ? (await this.labels()).map(item => item.name) : (await this.contactRawPayload(id)).labels.map(item => item.name); }
  override async tagContactAdd(name: string, id: string): Promise<void> {
    let label = (await this.labels()).find(item => item.name === name);
    if (!label) { await this.mutate("contact-labels", "POST", { name }); label = (await this.labels()).find(item => item.name === name); }
    if (!label) throw new Error("agent-wechat: created label is not available");
    const contact = await this.contactRawPayload(id);
    if (!contact.privacyVersion) throw new Error("agent-wechat: contact version unavailable; refresh contact before editing");
    await this.mutate(`contacts/${encodeURIComponent(id)}`, "PATCH", { expectedVersion: contact.privacyVersion, labelIds: [ ...new Set([ ...contact.labels.map(item => item.id), label.id ]) ] });
    this.dirtyPayload(PUPPET.types.Payload.Contact, id);
  }

  override async tagContactRemove(name: string, id: string): Promise<void> {
    const contact = await this.contactRawPayload(id);
    if (!contact.privacyVersion) throw new Error("agent-wechat: contact version unavailable; refresh contact before editing");
    await this.mutate(`contacts/${encodeURIComponent(id)}`, "PATCH", { expectedVersion: contact.privacyVersion, labelIds: contact.labels.filter(item => item.name !== name).map(item => item.id) });
    this.dirtyPayload(PUPPET.types.Payload.Contact, id);
  }

  override async tagContactDelete(name: string): Promise<void> {
    const label = (await this.labels()).find(item => item.name === name);
    if (!label) throw new Error(`agent-wechat: label not found: ${name}`);
    await this.mutate(`contact-labels/${label.id}`, "DELETE");
  }

  override async friendshipRawPayload(id: string): Promise<NativeContactRequest> {
    const request = await this.api().get<NativeContactRequest>(this.resource(`contact-requests/${encodeURIComponent(id)}`));
    if (!request.isContact && request.peerId) {
      rememberBounded(this.contactFallbacks, request.peerId, {
        addedAt: null,
        alias: null,
        displayName: request.displayName,
        gender: null,
        id: request.peerId,
        labels: [],
        nickname: request.displayName,
        region: null,
        relation: "unknown",
        remark: null,
        signature: null,
        source: null,
        username: request.peerId,
      }, 500);
    }
    return request;
  }

  override async friendshipRawPayloadParser(raw: NativeContactRequest): Promise<PUPPET.payloads.Friendship> { return mapFriendship(raw); }
  override async friendshipAccept(id: string): Promise<void> {
    const request = await this.friendshipRawPayload(id);
    if (!request.actionable) throw new Error("agent-wechat: friend request is not actionable");
    await this.mutate(`contact-requests/${encodeURIComponent(id)}/accept`, "POST", { expectedVersion: request.version }, true);
  }

  override async friendshipAdd(id: string, options?: PUPPET.types.FriendshipAddOptions): Promise<void> {
    let discovery = this.discoveries.get(id);
    if (discovery && discovery.expiresAt <= Date.now() / 1000) {
      this.discoveries.delete(id);
      discovery = undefined;
    }
    if (!discovery) {
      discovery = await this.api().request<NativeContactSearch>(this.resource("search/contacts"), { body: { query: id, ...(typeof options === "object" && options.roomId ? { groupId: options.roomId } : {}) }, method: "POST" });
    }
    if (!discovery.recipientRef) throw new Error("agent-wechat: discovery returned no friend-request reference");
    await this.mutate("contact-requests", "POST", { message: typeof options === "string" ? options : options?.hello ?? "", recipientRef: discovery.recipientRef }, true);
  }

  override async friendshipSearchPhone(_phone: string): Promise<string | null> { return unsupported("phone discovery (daemon has not verified it)"); }
  override async friendshipSearchHandle(handle: string): Promise<string | null> {
    const discovery = await this.api().request<NativeContactSearch>(this.resource("search/contacts"), { body: { query: handle }, method: "POST" });
    if (discovery.contactId) {
      this.discoveries.delete(handle);
      return discovery.contactId;
    }
    if (!discovery.recipientRef) return null;
    rememberBounded(this.discoveries, handle, discovery, 500);
    return handle;
  }

  override async friendshipSearchWeixin(query: string): Promise<string | null> {
    return this.friendshipSearchHandle(query);
  }

  override async conversationReadMark(conversationId: string, hasRead?: boolean): Promise<boolean | void> {
    if (hasRead === false) return unsupported("marking a conversation unread");
    const thread = await this.api().get<NativeThread>(this.resource(`threads/${encodeURIComponent(conversationId)}`));
    await this.api().request(this.resource(`threads/${encodeURIComponent(conversationId)}/read-state`), {
      body: { expectedVersion: thread.readStateVersion },
      method: "POST",
    });
    return true;
  }

  override async messageRawPayload(id: string): Promise<NativeMessage> {
    const cached = this.messages.get(id);
    if (cached) return cached;
    const raw = await this.api().get<NativeMessage>(this.resource(`messages/${encodeURIComponent(id)}`));
    this.rememberMessage(raw);
    return raw;
  }

  override async messageRawPayloadParser(raw: NativeMessage): Promise<PUPPET.payloads.Message> { return mapMessage(raw, this.currentUserId); }
  private rememberMessage(raw: NativeMessage): void {
    rememberBounded(this.messages, raw.id, raw, 1000);
  }

  override async messageContact(id: string): Promise<string> {
    const summary = (await this.messageRawPayload(id)).summary;
    if (summary?.kind !== "contact_card" || !(summary.contactId ?? summary.username)) throw new Error("agent-wechat: message has no resolved contact card identity");
    if (!summary.contactId && summary.username) {
      const name = summary.nickname ?? summary.username;
      rememberBounded(this.contactFallbacks, summary.username, {
        addedAt: null,
        alias: summary.alias ?? null,
        displayName: name,
        gender: null,
        id: summary.username,
        labels: [],
        nickname: name,
        region: null,
        relation: "unknown",
        remark: null,
        signature: null,
        source: null,
        username: summary.username,
      }, 500);
    }
    return (summary.contactId ?? summary.username)!;
  }

  override async messageFile(id: string): Promise<FileBoxInterface> { return messageMedia(this.api(), id); }
  override async messageImage(id: string, type: PUPPET.types.Image): Promise<FileBoxInterface> {
    const quality = type === PUPPET.types.Image.Thumbnail ? "thumbnail" : type === PUPPET.types.Image.Artwork ? "original" : "standard";
    return messageMedia(this.api(), id, quality);
  }

  override async messageMiniProgram(_id: string): Promise<PUPPET.payloads.MiniProgram> { return unsupported("mini-program extraction"); }
  override async messageUrl(id: string): Promise<PUPPET.payloads.UrlLink> {
    const link = (await this.messageRawPayload(id)).link;
    if (!link?.url) throw new Error("agent-wechat: message has no URL card");
    return { description: link.description ?? undefined, title: link.title ?? "", url: link.url };
  }

  override async messageLocation(id: string): Promise<PUPPET.payloads.Location> {
    return mapLocation(await this.messageRawPayload(id));
  }

  private async send(body: unknown): Promise<string | void> {
    const api = this.api();
    const result = await api.waitSend(await api.request<NativeSendIntent | MediaJob>(this.resource("sends"), { body, key: randomUUID(), method: "POST" }));
    // A server ID is not a local message ID; only return a canonical saved ID.
    if ("localMessageId" in result && result.localMessageId) return result.localMessageId;
    if ("phase" in result && result.result && typeof result.result === "object") {
      const media = result.result as { messageIds?: unknown; messageId?: unknown };
      if (Array.isArray(media.messageIds) && typeof media.messageIds[0] === "string") return media.messageIds[0];
      if (typeof media.messageId === "string") return media.messageId;
    }
  }

  override async messageSendText(threadId: string, text: string, mentionIdList?: string[]): Promise<string | void> {
    const body = buildTextSend(threadId, text, mentionIdList, id => {
      const names: string[] = [];
      const remembered = this.roomMemberNames.get(`${threadId}\0${id}`);
      if (remembered) names.push(remembered);
      const cachedMember = this.cache.roomMember.get(threadId)?.[id];
      if (cachedMember?.roomAlias) names.push(cachedMember.roomAlias);
      if (cachedMember?.name) names.push(cachedMember.name);
      const cachedContact = this.contactPayloadCache(id);
      if (cachedContact?.alias) names.push(cachedContact.alias);
      if (cachedContact?.name) names.push(cachedContact.name);
      return names;
    });
    return this.send(body);
  }

  override async messageSendContact(threadId: string, contactId: string): Promise<string | void> { return this.send({ contactId, kind: "contact_card", threadId }); }
  override async messageSendUrl(threadId: string, payload: PUPPET.payloads.UrlLink): Promise<string | void> {
    return this.send({
      kind: "share",
      threadId,
      title: payload.title,
      url: payload.url,
      ...(payload.description ? { description: payload.description } : {}),
      ...(payload.thumbnailUrl ? { thumbnailUrl: payload.thumbnailUrl } : {}),
    });
  }

  override async messageSendFile(threadId: string, file: FileBoxInterface): Promise<string | void> {
    if (file.metadata["type"] === "emoticon") return unsupported("sending arbitrary emoticon files; use a daemon sticker reference");
    const bytes = await file.toBuffer();
    const mediaType = detectMediaType(file, bytes);
    const source = await this.api().upload(bytes, safeFilename(file.name), mediaType);
    const kind = mediaType.startsWith("image/") ? "image" : mediaType.startsWith("video/") ? "video" : mediaType === "audio/silk" ? "voice" : "file";
    const voiceLength = file.metadata["voiceLength"];
    const durationMs = kind === "voice" && typeof voiceLength === "number" && Number.isInteger(voiceLength) && voiceLength > 0 ? voiceLength : null;
    return this.send({ durationMs, kind, playSeconds: null, sourceId: source.id, standardSourceId: null, threadId, thumbnailSourceId: null });
  }

  override async messageSendMiniProgram(_threadId: string, _payload: PUPPET.payloads.MiniProgram): Promise<string> { return unsupported("sending mini-programs"); }
  override async messageSendLocation(_threadId: string, _payload: PUPPET.payloads.Location): Promise<string> { return unsupported("sending locations"); }
  override async messageSendPost(_conversationId: string, _postPayload: PUPPET.payloads.Post): Promise<string | void> { return unsupported("sending posts"); }
  override async postRawPayload(_postId: string): Promise<unknown> { return unsupported("post payloads"); }
  override async postRawPayloadParser(_rawPayload: unknown): Promise<PUPPET.payloads.Post> { return unsupported("post payloads"); }
  override async postPublish(_payload: PUPPET.payloads.Post): Promise<string | void> { return unsupported("publishing posts"); }
  override async postSearch(_filter: PUPPET.filters.Post, _pagination?: PUPPET.filters.PaginationRequest): Promise<PUPPET.filters.PaginationResponse<string[]>> { return unsupported("searching posts"); }
  override async tap(_postId: string, _type?: PUPPET.types.Tap, _tap?: boolean): Promise<boolean | void> { return unsupported("post taps"); }
  override async tapSearch(_postId: string, _query?: PUPPET.filters.Tap, _pagination?: PUPPET.filters.PaginationRequest): Promise<PUPPET.filters.PaginationResponse<PUPPET.payloads.Tap>> { return unsupported("searching post taps"); }
  override async messageRecall(id: string): Promise<boolean> {
    const message = await this.messageRawPayload(id);
    if (!message.serverId) throw new Error("agent-wechat: recall requires the exact server ID");
    await this.mutate(`messages/${encodeURIComponent(id)}/recall`, "POST", { serverId: message.serverId }, true);
    this.messages.delete(id);
    this.dirtyPayload(PUPPET.types.Payload.Message, id);
    return true;
  }

  override async messageForward(destination: string, id: string): Promise<string | void> {
    const op = await this.mutate("forwards", "POST", { destination, messageIds: [ id ], mode: "separate" }, true);
    const result = op.result as MessageForwardResult;
    if (result.partial || result.remoteOutcome !== "accepted") throw new Error("agent-wechat: forward did not complete fully");
    return result.items[0]?.localMessageId ?? undefined;
  }

  override async roomList(): Promise<string[]> { return (await this.api().all<NativeGroup>(this.resource("groups"))).map(item => item.id); }
  override async roomRawPayload(id: string): Promise<NativeGroup> { return this.api().get(this.resource(`groups/${encodeURIComponent(id)}`)); }
  override async roomRawPayloadParser(raw: NativeGroup): Promise<PUPPET.payloads.Room> { return mapRoom(raw, await this.roomMemberList(raw.id)); }
  override async roomMemberList(id: string): Promise<string[]> { return (await this.api().all<NativeGroupMember>(this.resource(`groups/${encodeURIComponent(id)}/members`))).map(item => item.username); }
  override async roomMemberRawPayload(roomId: string, id: string): Promise<NativeGroupMember> {
    const result = await this.api().get<NativeGroupMemberLookup>(this.resource(`groups/${encodeURIComponent(roomId)}/members/${encodeURIComponent(id)}`));
    if (!result.member) throw new Error(`agent-wechat: group member ${id} is ${result.state}`);
    const label = result.member.roomDisplayName || result.member.nickname || result.member.displayName;
    if (label) rememberBounded(this.roomMemberNames, `${roomId}\0${id}`, label, 2000);
    return result.member;
  }

  override async roomMemberRawPayloadParser(raw: NativeGroupMember): Promise<PUPPET.payloads.RoomMember> { return mapRoomMember(raw); }
  override async roomAdd(id: string, contactId: string): Promise<void> {
    await this.mutate(`groups/${encodeURIComponent(id)}/members`, "POST", { members: [ contactId ] }, true);
    this.dirtyPayload(PUPPET.types.Payload.Room, id);
    this.cache.roomMember.delete(id);
    this.clearRoomMemberNames(id);
  }

  override async roomDel(id: string, contactId: string): Promise<void> {
    await this.mutate(`groups/${encodeURIComponent(id)}/members`, "DELETE", { members: [ contactId ] }, true);
    this.dirtyPayload(PUPPET.types.Payload.Room, id);
    this.cache.roomMember.delete(id);
    this.clearRoomMemberNames(id);
  }

  override async roomCreate(members: string[], topic?: string): Promise<string> {
    const op = await this.mutate("groups", "POST", { members, ...(topic !== undefined ? { name: topic } : {}) }, true);
    const result = op.result as { groupId?: string; targetId?: string };
    const id = result.groupId ?? result.targetId;
    if (!id) throw new Error("agent-wechat: group creation succeeded without a group ID");
    return id;
  }

  override async roomQuit(id: string): Promise<void> {
    await this.mutate(`groups/${encodeURIComponent(id)}/leave`, "POST", undefined, true);
    this.dirtyPayload(PUPPET.types.Payload.Room, id);
    this.cache.roomMember.delete(id);
    this.clearRoomMemberNames(id);
  }

  override roomTopic(id: string): Promise<string>;
  override roomTopic(id: string, topic: string): Promise<void>;
  override async roomTopic(id: string, topic?: string): Promise<string | void> {
    if (topic === undefined) { const raw = await this.roomRawPayload(id); return raw.name ?? raw.displayName ?? ""; }
    await this.mutate(`groups/${encodeURIComponent(id)}`, "PATCH", { name: topic }, true);
    this.dirtyPayload(PUPPET.types.Payload.Room, id);
  }

  override roomAnnounce(id: string): Promise<string>;
  override roomAnnounce(id: string, text: string): Promise<void>;
  override async roomAnnounce(id: string, text?: string): Promise<string | void> {
    if (text === undefined) return (await this.roomRawPayload(id)).announcement ?? "";
    await this.mutate(`groups/${encodeURIComponent(id)}/announcement`, text === "" ? "DELETE" : "PUT", text === "" ? undefined : { text }, text !== "");
    this.dirtyPayload(PUPPET.types.Payload.Room, id);
  }

  override async roomQRCode(id: string): Promise<string> { return this.qrCode(`groups/${encodeURIComponent(id)}/qr-code`); }
  override async roomAvatar(id: string): Promise<FileBoxInterface> { return this.contactAvatar(id); }
  override async roomInvitationAccept(_id: string): Promise<void> { unsupported("room invitation acceptance"); }
  override async roomInvitationRawPayload(_id: string): Promise<PUPPET.payloads.RoomInvitation> { return unsupported("room invitation payloads"); }
  override async roomInvitationRawPayloadParser(raw: PUPPET.payloads.RoomInvitation): Promise<PUPPET.payloads.RoomInvitation> { return raw; }

  private async consumeEvents(after: string, signal: AbortSignal): Promise<void> {
    for await (const raw of this.api().events({ after, signal })) {
      if (signal.aborted) break;
      try {
        await this.handleEvent(raw);
      } catch (error) {
        // One unreadable event (a deleted message, a transient failure) must not end the stream.
        this.emit("error", { data: error instanceof Error ? error.message : String(error) });
      }
      if (this.controller?.signal.aborted) break;
    }
  }

  private async handleEvent(raw: NativeEvent): Promise<void> {
    const event = raw as NativeKnownEvent;
    switch (event.kind) {
      case "message.committed": {
        const id = event.data.messageId;
        if (this.emittedMessages.has(id)) break;
        const message = await this.api().get<NativeMessage>(this.resource(`messages/${encodeURIComponent(id)}`));
        this.rememberMessage(message);
        this.emittedMessages.add(id);
        if (this.emittedMessages.size > 2000) this.emittedMessages.delete(this.emittedMessages.values().next().value!);
        this.emit("message", { messageId: id });
        break;
      }
      case "message.updated": case "message.recalled":
        if (event.data.messageId) { this.messages.delete(event.data.messageId); this.dirtyPayload(PUPPET.types.Payload.Message, event.data.messageId); }
        break;
      case "contact.updated":
        if (event.data.contactId && !isGroupId(event.data.contactId)) {
          this.discoveries.delete(event.data.contactId);
          this.contactFallbacks.delete(event.data.contactId);
          this.dirtyPayload(PUPPET.types.Payload.Contact, event.data.contactId);
        }
        break;
      case "group.updated":
        if (event.data.groupId) {
          this.dirtyPayload(PUPPET.types.Payload.Room, event.data.groupId);
          this.cache.roomMember.delete(event.data.groupId);
          this.clearRoomMemberNames(event.data.groupId);
        }
        break;
      case "friend_request.updated": {
        if (!event.data.requestId) break;
        const request = await this.friendshipRawPayload(event.data.requestId);
        if (this.friendshipVersions.get(request.id) === request.version) break;
        rememberBounded(this.friendshipVersions, request.id, request.version, 2000);
        this.cache.friendship.delete(request.id);
        this.emit("friendship", { friendshipId: request.id });
        break;
      }
      case "account.updated": case "account.connection":
        if (event.data.authentication === "logged_out" || (event.kind === "account.connection" && event.data.state === "auth_required")) {
          await this.handleSessionLoggedOut("agent-wechat session logged out");
        }
        break;
      default: break;
    }
  }

}

export { PuppetPadlocal, VERSION };
export default PuppetPadlocal;
