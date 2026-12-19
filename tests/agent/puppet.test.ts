import { test } from "node:test";
import assert from "node:assert/strict";
import * as PUPPET from "wechaty-puppet";
import { FileBox } from "file-box";
import { PuppetPadlocal } from "../../src/puppet-padlocal.js";
import { AgentApiError, AgentClient } from "../../src/agent/client.js";
import { mapContact, mapMessage, mapRoomMember } from "../../src/agent/mappers.js";
import { chooseAsset, messageMedia } from "../../src/agent/media.js";
import type { NativeContact, NativeMessage, MediaAsset, NativeOperation, NativeSendIntent, NativeContactRequest } from "../../src/agent/types.js";

const contact: NativeContact = { addedAt: null, alias: "handle", displayName: "Remark", gender: "female", id: "wxid_friend", labels: [ { id: 2, name: "Tag" } ], nickname: "Name", privacyVersion: "version-1", region: { city: "Hangzhou", country: "CN", province: "Zhejiang" }, relation: "friend", remark: "Remark", signature: "hello", source: null, username: "wxid_friend" };
const message: NativeMessage = { accountId: "account", body: "Hello", createdAt: "2026-12-18T00:00:00Z", direction: "incoming", id: "opaque/local", media: [], mentions: { all: false, self: true, source: "msgsource.atuserlist", state: "known", userIds: [ "wxid_self" ] }, senderId: "wxid_friend", serverId: "18446744073709551614", threadId: "room@chatroom", type: 1, version: "1" };
function client(handler: (path: string, init: RequestInit) => unknown): AgentClient {
  return new AgentClient({
    accountId: "account",
    baseUrl: "http://127.0.0.1:18000",
    fetch: (async(url, init = {}) => {
      const result = handler(new URL(String(url)).pathname, init);
      return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" }, status: 200 });
    }) as typeof fetch,
    pollIntervalMs: 0,
    token: "synthetic",
  });
}
function puppet(api: AgentClient): PuppetPadlocal {
  const result = new PuppetPadlocal();
  Reflect.set(result, "_client", api);
  return result;
}
function operation(result: unknown = {}): NativeOperation { return { accountId: "account", createdAt: "", id: "operation", kind: "contact_mutation", result, state: "succeeded", updatedAt: "" }; }

void test("a failed message read emits error and keeps the event stream alive", async() => {
  let pages = 0;
  const controller = new AbortController();
  const api = new AgentClient({
    accountId: "account",
    baseUrl: "http://127.0.0.1:18000",
    fetch: (async(url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/events")) {
        pages++;
        if (pages > 1) { controller.abort(); throw new Error("test ends the long poll"); }
        const items = [ { createdAt: "", cursor: "1", data: { messageId: "m/gone" }, kind: "message.committed" }, { createdAt: "", cursor: "2", data: { messageId: "m/kept" }, kind: "message.committed" } ];
        return new Response(JSON.stringify({ items, nextCursor: "2" }), { headers: { "Content-Type": "application/json" } });
      }
      if (decodeURIComponent(path).endsWith("/m/gone")) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify(message), { headers: { "Content-Type": "application/json" } });
    }) as typeof fetch,
    pollIntervalMs: 0,
    signal: controller.signal,
    token: "synthetic",
  });
  const puppet = new PuppetPadlocal();
  Reflect.set(puppet, "_client", api);
  const errors: (string | undefined)[] = [];
  const messages: string[] = [];
  puppet.on("error", payload => { errors.push(payload.data); });
  puppet.on("message", (payload: { messageId: string }) => { messages.push(payload.messageId); });
  await assert.rejects(Reflect.get(puppet, "consumeEvents").call(puppet, "0", controller.signal));
  assert.deepEqual(errors.length, 1);
  assert.deepEqual(messages, [ "m/kept" ]);
});

void test("mapping preserves group sender, opaque local ID, mentions and exact recall type", () => {
  const mapped = mapMessage(message, "wxid_self");
  assert.equal(mapped.id, "opaque/local");
  assert.equal(mapped.talkerId, "wxid_friend");
  assert.equal("roomId" in mapped && mapped.roomId, "room@chatroom");
  assert.deepEqual("mentionIdList" in mapped && mapped.mentionIdList, [ "wxid_self" ]);
  assert.equal(mapMessage({ ...message, recall: { observedAt: "2026-12-18T00:00:00Z", replacementText: "recalled" } }, "wxid_self").type, PUPPET.types.Message.Recalled);
  assert.equal(mapContact(contact).alias, "Remark");
  assert.equal(mapContact(contact).handle, "handle");
  assert.equal(mapContact(contact).city, "Hangzhou");
});

void test("alias clear submits empty remark with inspected version", async() => {
  let body: unknown;
  const bot = puppet(client((path, init) => {
    if (init.method === "PATCH") { body = JSON.parse(String(init.body)); return operation(); }
    return contact;
  }));
  await bot.contactAlias(contact.id, "");
  assert.deepEqual(body, { expectedVersion: "version-1", remark: "" });
});

void test("tag removal retains contact version and removes only named label", async() => {
  let body: unknown;
  const bot = puppet(client((_path, init) => {
    if (init.method === "PATCH") { body = JSON.parse(String(init.body)); return operation(); }
    return contact;
  }));
  await bot.tagContactRemove("Tag", contact.id);
  assert.deepEqual(body, { expectedVersion: "version-1", labelIds: [] });
});

void test("topic getter does no mutation and setter can clear", async() => {
  const methods: string[] = [];
  const bot = puppet(client((_path, init) => {
    methods.push(init.method ?? "GET");
    return init.method === "PATCH" ? operation() : { id: "room@chatroom", name: "Topic" };
  }));
  assert.equal(await bot.roomTopic("room@chatroom"), "Topic");
  await bot.roomTopic("room@chatroom", "");
  assert.deepEqual(methods, [ "GET", "PATCH" ]);
});

void test("text send returns projected local ID and never server ID", async() => {
  const accepted: NativeSendIntent = { accountId: "account", clientId: "client", createdAt: "", destination: "friend", errorCode: null, id: "send", localMessageId: "local-id", serverId: "123456789", state: "accepted" };
  const bot = puppet(client((_path, init) => { assert.ok(new Headers(init.headers).get("Idempotency-Key")); return accepted; }));
  assert.equal(await bot.messageSendText("friend", "hello"), "local-id");
  delete accepted.localMessageId;
  assert.equal(await bot.messageSendText("friend", "hello"), undefined);
});

void test("friend search resolves an already saved contact without a recipient reference", async() => {
  const bot = puppet(client(() => ({ contactId: "wxid_existing", displayName: "Existing", expiresAt: 0, recipientRef: null, source: "wechat" })));
  assert.equal(await bot.friendshipSearchWeixin("handle"), "wxid_existing");
});

void test("partial group membership never reports successful room add", async() => {
  const bot = puppet(client(() => ({ ...operation({ memberOutcome: "partial", unconfirmedMembers: [ "missing" ] }), kind: "group_mutation" })));
  await assert.rejects(bot.roomAdd("room@chatroom", "missing"), /unconfirmed members/);
});

void test("unavailable requested image does not silently return a thumbnail", async() => {
  const asset = { actualVariant: "thumbnail", contentUrl: "/content", id: "asset", state: "available", variant: "original" } as MediaAsset;
  const api = client(() => ({ items: [ asset ] }));
  await assert.rejects(messageMedia(api, "message", "original"), /requested original media, received thumbnail/);
});

void test("best video chooses playable normal bytes before JPEG thumbnail", () => {
  const assets = [ { id: "thumb", variant: "thumbnail" }, { id: "video", variant: "normal" } ] as MediaAsset[];
  assert.equal(chooseAsset(assets, "best")?.id, "video");
});

void test("unsupported sending rejects before uploading", async() => {
  const bot = puppet(client(() => { throw new Error("network must not be used"); }));
  const file = FileBox.fromBuffer(Buffer.from("gif"), "sticker.gif");
  file.metadata = { type: "emoticon" };
  await assert.rejects(bot.messageSendFile("friend", file), /unsupported/);
});

void test("QR code uses original header content and rejects unsupported image decoding", async() => {
  const api = client(() => { throw new Error("network must not be used"); });
  Reflect.set(api, "qrCode", async() => ({ bytes: Buffer.from("jpeg"), contentType: "image/jpeg", url: "https://weixin.qq.com/q/example" }));
  const bot = puppet(api);
  assert.equal(await bot.roomQRCode("room@chatroom"), "https://weixin.qq.com/q/example");
  Reflect.set(api, "qrCode", async() => ({ bytes: Buffer.from("jpeg"), contentType: "image/jpeg", url: null }));
  await assert.rejects(bot.contactSelfQRCode(), /unsupported/);
});

void test("contact.updated ignores chatroom IDs and dirties regular contacts", async() => {
  const bot = puppet(client(() => { throw new Error("network must not be used"); }));
  const dirtied: { payloadId: string; payloadType: PUPPET.types.Payload }[] = [];
  bot.dirtyPayload = (payloadType, payloadId) => { dirtied.push({ payloadId, payloadType }); };
  const handleEvent = Reflect.get(bot, "handleEvent").bind(bot) as (event: unknown) => Promise<void>;
  await handleEvent({ createdAt: "", cursor: "1", data: { contactId: "12345@chatroom" }, kind: "contact.updated" });
  await handleEvent({ createdAt: "", cursor: "2", data: { contactId: "wxid_friend" }, kind: "contact.updated" });
  assert.deepEqual(dirtied, [ { payloadId: "wxid_friend", payloadType: PUPPET.types.Payload.Contact } ]);
});

void test("group.updated dirties room payload without emitting RoomMember dirty", async() => {
  const bot = puppet(client(() => { throw new Error("network must not be used"); }));
  const dirtied: { payloadId: string; payloadType: PUPPET.types.Payload }[] = [];
  bot.dirtyPayload = (payloadType, payloadId) => { dirtied.push({ payloadId, payloadType }); };
  const deletedRoomMembers: string[] = [];
  const originalDelete = bot.cache.roomMember.delete.bind(bot.cache.roomMember);
  bot.cache.roomMember.delete = (key: string) => {
    deletedRoomMembers.push(key);
    return originalDelete(key);
  };
  const handleEvent = Reflect.get(bot, "handleEvent").bind(bot) as (event: unknown) => Promise<void>;
  await handleEvent({ createdAt: "", cursor: "3", data: { groupId: "12345@chatroom" }, kind: "group.updated" });
  assert.deepEqual(dirtied, [ { payloadId: "12345@chatroom", payloadType: PUPPET.types.Payload.Room } ]);
  assert.deepEqual(deletedRoomMembers, [ "12345@chatroom" ]);
});

void test("roomMemberPayloadDirty and dirtyPayload(RoomMember) clear cache without emitting dirty", async() => {
  const bot = puppet(client(() => { throw new Error("network must not be used"); }));
  let emitted = 0;
  bot.on("dirty", () => { emitted++; });
  bot.cache.roomMember.set("room@chatroom", { alice: { avatar: "", id: "alice", name: "Alice" } });
  await bot.roomMemberPayloadDirty("room@chatroom");
  assert.equal(bot.cache.roomMember.get("room@chatroom"), undefined);
  bot.cache.roomMember.set("room2@chatroom", { bob: { avatar: "", id: "bob", name: "Bob" } });
  bot.dirtyPayload(PUPPET.types.Payload.RoomMember, "room2@chatroom");
  assert.equal(bot.cache.roomMember.get("room2@chatroom"), undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(emitted, 0);
});

void test("friendshipSearch works via handle and weixin", async() => {
  const bot = puppet(client((path, init) => {
    assert.ok(path.endsWith("/search/contacts"));
    const body = JSON.parse(String(init.body)) as { query: string };
    return { contactId: body.query === "existing" ? "wxid_existing" : null, displayName: body.query, expiresAt: Date.now() / 1000 + 60, recipientRef: body.query === "new_user" ? "ref-1" : null, source: "wechat" };
  }));
  assert.equal(await bot.friendshipSearch({ handle: "existing" }), "wxid_existing");
  assert.equal(await bot.friendshipSearch({ weixin: "new_user" }), "new_user");
});

void test("stranger friendship and contact card fall back without 404 and refresh clears friendship cache", async() => {
  let reqState: NativeContactRequest = {
    actionable: true,
    attention: true,
    direction: "incoming",
    displayName: "Stranger Name",
    history: [],
    id: "req-1",
    isContact: false,
    message: "hi",
    peerId: "wxid_stranger",
    state: "request_received",
    updatedAt: 100,
    version: "v1",
  };
  const api = new AgentClient({
    accountId: "account",
    baseUrl: "http://127.0.0.1:18000",
    fetch: (async(url) => {
      const path = decodeURIComponent(new URL(String(url)).pathname);
      if (path.endsWith("/contact-requests/req-1")) return new Response(JSON.stringify(reqState), { headers: { "Content-Type": "application/json" } });
      if (path.endsWith("/contacts/wxid_stranger") || path.endsWith("/contacts/wxid_card")) return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
      if (path.endsWith("/messages/card-msg")) {
        return new Response(JSON.stringify({ ...message, id: "card-msg", summary: { cardKind: "personal", kind: "contact_card", nickname: "Card User", username: "wxid_card" }, type: 42 }), { headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`Unexpected path: ${path}`);
    }) as typeof fetch,
    pollIntervalMs: 0,
    token: "synthetic",
  });
  const bot = puppet(api);
  const f1 = await bot.friendshipPayload("req-1");
  assert.equal(f1.type, PUPPET.types.Friendship.Receive);
  const stranger = await bot.contactRawPayload("wxid_stranger");
  assert.equal(stranger.displayName, "Stranger Name");
  const cardId = await bot.messageContact("card-msg");
  assert.equal(cardId, "wxid_card");
  assert.equal((await bot.contactRawPayload("wxid_card")).displayName, "Card User");

  reqState = { ...reqState, actionable: false, isContact: true, state: "contact", version: "v2" };
  const events: string[] = [];
  bot.on("friendship", payload => { events.push(payload.friendshipId); });
  const handleEvent = Reflect.get(bot, "handleEvent").bind(bot) as (event: unknown) => Promise<void>;
  await handleEvent({ createdAt: "", cursor: "1", data: { requestId: "req-1" }, kind: "friend_request.updated" });
  assert.deepEqual(events, [ "req-1" ]);
  assert.equal((await bot.friendshipPayload("req-1")).type, PUPPET.types.Friendship.Confirm);
});

void test("mapMessage handles @im.chatroom, null senderId, and mention-all without notify@all", () => {
  const imMsg = mapMessage({ ...message, direction: null, mentions: { all: true, self: true, source: "msgsource.atuserlist", state: "known", userIds: [] }, senderId: null, threadId: "team@im.chatroom" }, "wxid_self");
  assert.equal("roomId" in imMsg && imMsg.roomId, "team@im.chatroom");
  assert.equal(imMsg.talkerId, "wxid_self");
  assert.deepEqual("mentionIdList" in imMsg && imMsg.mentionIdList, [ "wxid_self" ]);

  const patMsg = mapMessage({ ...message, direction: "incoming", mentions: { all: false, self: false, source: null, state: "known", userIds: [] }, senderId: null, summary: { fromId: "wxid_patter", kind: "pat", pattedId: "wxid_self", targetsSelf: true, template: "$" + "{wxid_patter}" }, threadId: "room@chatroom", type: 10000 }, "wxid_self");
  assert.equal(patMsg.talkerId, "wxid_patter");
});

void test("messageSendText converts Wechaty mentions to inline positions and deduplicates repeated IDs", async() => {
  const bodies: unknown[] = [];
  const accepted: NativeSendIntent = { accountId: "account", clientId: "client", createdAt: "", destination: "room@chatroom", errorCode: null, id: "send", localMessageId: "local-id", serverId: "1", state: "accepted" };
  const bot = puppet(client((_path, init) => {
    bodies.push(JSON.parse(String(init.body)));
    return accepted;
  }));
  bot.cache.contact.set("wxid_alice", { avatar: "", gender: PUPPET.types.ContactGender.Unknown, id: "wxid_alice", name: "Alice", phone: [], type: PUPPET.types.Contact.Individual });
  await bot.messageSendText("room@chatroom", "@Alice\u2005@Alice hello", [ "wxid_alice", "wxid_alice" ]);
  assert.deepEqual(bodies[0], {
    kind: "text",
    mentions: {
      positions: [ { end: 7, index: 0, start: 0 }, { end: 14, index: 0, start: 7 } ],
      userIds: [ "wxid_alice" ],
    },
    text: "@Alice\u2005@Alice\u2005hello",
    threadId: "room@chatroom",
  });
  await bot.messageSendText("room@chatroom", "@所有人 大家注意", [ "notify@all" ]);
  assert.deepEqual(bodies[1], {
    kind: "text",
    mentions: { all: true, positions: [ { end: 5, index: 0, start: 0 } ] },
    text: "@所有人\u2005大家注意",
    threadId: "room@chatroom",
  });
});

void test("messageSendFile detects silk voice and contactAvatar sniffs media type", async() => {
  let uploadType = "";
  let sendBody: unknown;
  let avatarType = "";
  const api = new AgentClient({
    accountId: "account",
    baseUrl: "http://127.0.0.1:18000",
    fetch: (async(url, init = {}) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/uploads")) {
        const file = (init.body as FormData).get("file") as File;
        uploadType = file.type;
        return new Response(JSON.stringify({ id: "src-1" }), { headers: { "Content-Type": "application/json" } });
      }
      if (path.endsWith("/sends")) {
        sendBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ accountId: "account", clientId: "c", createdAt: "", destination: "friend", errorCode: null, id: "s1", state: "accepted" }), { headers: { "Content-Type": "application/json" } });
      }
      if (path.endsWith("/profile/avatar")) {
        avatarType = new Headers(init.headers).get("Content-Type") ?? "";
        return new Response("{}", { headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`Unexpected path: ${path}`);
    }) as typeof fetch,
    pollIntervalMs: 0,
    token: "synthetic",
  });
  const bot = puppet(api);
  Reflect.set(bot, "__currentUserId", "wxid_self");
  const voice = FileBox.fromBuffer(Buffer.from("#!SILK_V3abc"), "voice.silk");
  voice.metadata = { voiceLength: 1500 };
  await bot.messageSendFile("friend", voice);
  assert.equal(uploadType, "audio/silk");
  assert.deepEqual(sendBody, { durationMs: 1500, kind: "voice", playSeconds: null, sourceId: "src-1", standardSourceId: null, threadId: "friend", thumbnailSourceId: null });

  const png = FileBox.fromBuffer(Buffer.from([ 137, 80, 78, 71, 13, 10, 26, 10, 0 ]), "avatar");
  await bot.contactAvatar("wxid_self", png);
  assert.equal(avatarType, "image/png");
});

void test("messageSendUrl strips unknown fields and empty optional URLs", async() => {
  let body: unknown;
  const accepted: NativeSendIntent = { accountId: "account", clientId: "c", createdAt: "", destination: "friend", errorCode: null, id: "s1", serverId: null, state: "accepted" };
  const bot = puppet(client((_path, init) => { body = JSON.parse(String(init.body)); return accepted; }));
  await bot.messageSendUrl("friend", { description: "", extra: "bad", thumbnailUrl: "", title: "Hello", url: "https://example.com" } as PUPPET.payloads.UrlLink);
  assert.deepEqual(body, { kind: "share", threadId: "friend", title: "Hello", url: "https://example.com" });
});

void test("chooseAsset best prefers available standard over expired original", () => {
  const assets = [
    { id: "orig", state: "expired", variant: "original" },
    { id: "std", state: "available", variant: "standard" },
    { id: "thumb", state: "available", variant: "thumbnail" },
  ] as MediaAsset[];
  assert.equal(chooseAsset(assets, "best")?.id, "std");
});

void test("mapContact and mapRoomMember fall back when nickname is empty string", () => {
  assert.equal(mapContact({ ...contact, displayName: "Display", nickname: "" }).name, "Display");
  assert.equal(mapRoomMember({ displayName: "MemberDisplay", id: "u1", nickname: "", roomDisplayName: "", username: "u1" }).name, "MemberDisplay");
  assert.equal(mapRoomMember({ displayName: "MemberDisplay", id: "u1", nickname: "", roomDisplayName: "", username: "u1" }).roomAlias, undefined);
});

void test("messageLocation, conversationReadMark, metadata, and auth_required logout", async() => {
  let readBody: unknown;
  const api = client((path, init) => {
    if (path.endsWith("/messages/loc-1")) {
      return { ...message, id: "loc-1", location: { address: "Road 1", coordinateSystem: "unknown", latitude: 30.1, longitude: 120.2, mapType: null, name: "Cafe", poiId: null, scale: 15 }, type: 48 };
    }
    if (path.endsWith("/threads/friend")) return { accountId: "account", displayName: "Friend", history: {}, id: "friend", kind: "direct", peerId: "friend", readStateVersion: "rv-1", unreadCount: 2 };
    if (path.endsWith("/threads/friend/read-state")) {
      readBody = JSON.parse(String(init.body));
      return { ok: true };
    }
    return {};
  });
  const bot = puppet(api);
  assert.deepEqual(await bot.messageLocation("loc-1"), { accuracy: 15, address: "Road 1", latitude: 30.1, longitude: 120.2, name: "Cafe" });
  assert.equal(await bot.conversationReadMark("friend", true), true);
  assert.deepEqual(readBody, { expectedVersion: "rv-1" });
  await assert.rejects(bot.conversationReadMark("friend", false), /unsupported/);
  assert.equal(bot.name(), "wechaty-puppet-padlocal");
  assert.equal(bot.version(), PuppetPadlocal.VERSION);

  const controller = new AbortController();
  Reflect.set(bot, "controller", controller);
  Reflect.set(bot, "__currentUserId", "wxid_self");
  const handleEvent = Reflect.get(bot, "handleEvent").bind(bot) as (event: unknown) => Promise<void>;
  let loggedOut = false;
  bot.once("logout", () => { loggedOut = true; });
  await handleEvent({ createdAt: "", cursor: "1", data: { state: "auth_required" }, kind: "account.connection" });
  assert.equal(loggedOut, true);
  assert.equal(controller.signal.aborted, true);
});

void test("onStart rejects invalid options and returns promptly while onStop aborts cleanly", async() => {
  const bad = new PuppetPadlocal({ pollIntervalMs: 1.5 });
  await assert.rejects(bad.onStart(), error => error instanceof Error && /positive integers/.test(error.message));

  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async(_input, init) => {
    fetchCalled = true;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  };
  try {
    const bot = new PuppetPadlocal({ autoStart: false, endpoint: "https://unreachable.invalid", token: "synthetic" });
    await bot.onStart();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(fetchCalled, true);
    await bot.onStop();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

void test("AgentApiError is preserved for non-fallback 404 contacts", async() => {
  const api = new AgentClient({
    accountId: "account",
    baseUrl: "http://127.0.0.1:18000",
    fetch: (async() => new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 })) as typeof fetch,
    pollIntervalMs: 0,
    token: "synthetic",
  });
  const bot = puppet(api);
  await assert.rejects(bot.contactRawPayload("missing"), error => error instanceof AgentApiError && error.status === 404);
});

void test("onStop stops an auto-started daemon once and swallows stop errors", async() => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async(_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  });
  try {
    let stopCalls = 0;
    const bot = new PuppetPadlocal({ endpoint: "http://127.0.0.1:18000", token: "synthetic" });
    Reflect.set(bot, "bootstrapRunner", async() => ({
      account: { authenticated: true, connection: "online", id: "acc", ownUsername: "wxid_self" },
      accountId: "acc",
      baseUrl: "http://127.0.0.1:18000",
      dataDir: "/test/data",
      eventCursor: "0",
      startedDaemon: true,
      stopDaemon: async() => { stopCalls++; throw new Error("stop failed"); },
      token: "synthetic",
    }));
    await bot.onStart();
    await Reflect.get(bot, "startup");
    await bot.onStop();
    await bot.onStop();
    assert.equal(stopCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

void test("onStop never stops a pre-existing daemon", async() => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async(_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  });
  try {
    const bot = new PuppetPadlocal({ endpoint: "http://127.0.0.1:18000", token: "synthetic" });
    Reflect.set(bot, "bootstrapRunner", async() => ({
      account: { authenticated: true, connection: "online", id: "acc", ownUsername: "wxid_self" },
      accountId: "acc",
      baseUrl: "http://127.0.0.1:18000",
      dataDir: "/test/data",
      eventCursor: "0",
      startedDaemon: false,
      token: "synthetic",
    }));
    await bot.onStart();
    await Reflect.get(bot, "startup");
    await bot.onStop();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

void test("post-bootstrap failure stops an auto-started daemon before emitting error", async() => {
  const events: string[] = [];
  let stopCalls = 0;
  const bot = new PuppetPadlocal({ endpoint: "http://127.0.0.1:18000", token: "synthetic" });
  bot.on("error", () => { events.push("error"); });
  Reflect.set(bot, "bootstrapRunner", async() => ({
    account: { authenticated: true, connection: "online", id: "acc" },
    accountId: "acc",
    baseUrl: "http://127.0.0.1:18000",
    dataDir: "/test/data",
    eventCursor: "0",
    startedDaemon: true,
    stopDaemon: async() => {
      stopCalls++;
      events.push("stop");
    },
    token: "synthetic",
  }));
  await bot.onStart();
  await Reflect.get(bot, "startup");
  assert.deepEqual(events, [ "stop", "error" ]);
  await bot.onStop();
  assert.equal(stopCalls, 1);
});

void test("onStop while waiting on QR scan stops an auto-started daemon cleanly", async() => {
  let stopCalls = 0;
  let scanned = false;
  const bot = new PuppetPadlocal({ endpoint: "http://127.0.0.1:18000", token: "synthetic" });
  bot.on("scan", () => { scanned = true; });
  Reflect.set(bot, "bootstrapRunner", async(_options: unknown, callbacks: { onScan?: (scan: unknown) => void }, signal?: AbortSignal) => {
    callbacks.onScan?.({ generation: 1, qrcode: "weixin://qr", status: "waiting" });
    await new Promise<void>(resolve => {
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return {
      account: { authenticated: false, id: "acc" },
      accountId: "acc",
      baseUrl: "http://127.0.0.1:18000",
      dataDir: "/test/data",
      eventCursor: "0",
      startedDaemon: true,
      stopDaemon: async() => { stopCalls++; },
      token: "synthetic",
    };
  });
  await bot.onStart();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(scanned, true);
  await bot.onStop();
  assert.equal(stopCalls, 1);
});
