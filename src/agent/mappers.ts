import * as PUPPET from "wechaty-puppet";
import type { NativeContact, NativeContactRequest, NativeGroup, NativeGroupMember, NativeMessage } from "./types.js";

// WeChat wire type codes (the daemon deliberately retains these numbers).
const Message = { App: 49, Contact: 42, Image: 3, Location: 48, Recalled: 10002, ShortVideo: 62, Sticker: 47, Text: 1, Video: 43, Voice: 34 } as const;
const App = { File: 6, History: 19, Link: 5, MiniProgram: 33, MiniProgram2: 36, Note: 53, Quote: 57, RedPacket: 2001, Sticker: 8, Transfer: 2000 } as const;

export function messageType(raw: NativeMessage): PUPPET.types.Message {
  const T = PUPPET.types.Message;
  if (raw.recall || raw.type === Message.Recalled) return T.Recalled;
  switch (raw.type) {
    case Message.Text: return T.Text;
    case Message.Image: return T.Image;
    case Message.Voice: return T.Audio;
    case Message.Contact: return T.Contact;
    case Message.Video: case Message.ShortVideo: return T.Video;
    case Message.Sticker: return T.Emoticon;
    case Message.Location: return T.Location;
    case Message.App:
      switch (raw.appMessageType) {
        case App.File: return T.Attachment;
        case App.Sticker: return T.Emoticon;
        case App.History: return T.ChatHistory;
        case App.MiniProgram: case App.MiniProgram2: return T.MiniProgram;
        case App.Note: return T.GroupNote;
        case App.Transfer: return T.Transfer;
        case App.RedPacket: return T.RedEnvelope;
        case App.Quote: return T.Text;
        default: return raw.link ? T.Url : T.Unknown;
      }
    default: return T.Unknown;
  }
}

export function isGroupId(id: string): boolean {
  return id.endsWith("@chatroom") || id.endsWith("@im.chatroom");
}

function nonEmpty(...values: Array<string | null | undefined>): string {
  for (const value of values) {
    if (value && value.length > 0) return value;
  }
  return "";
}

function safeMentionLabel(label: string): boolean {
  return label.trim().length > 0 && label.length <= 1024
    && !Array.from(label).some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 || ch === "\u2005");
}

function coversAll(positions: Array<{ index: number }>, count: number): boolean {
  const seen = new Set(positions.map(p => p.index));
  for (let i = 0; i < count; i++) {
    if (!seen.has(i)) return false;
  }
  return count > 0;
}

export function mapMessage(raw: NativeMessage, selfId: string): PUPPET.payloads.Message {
  const group = isGroupId(raw.threadId);
  const mentionIdList = [ ...new Set(raw.mentions.userIds.filter(id => id && id !== "notify@all")) ];
  // Wechaty calls Contact.find() for every mention ID; "notify@all" 404s on /contacts/.
  if (raw.mentions.all === true && raw.direction !== "outgoing" && selfId && !mentionIdList.includes(selfId)) {
    mentionIdList.push(selfId);
  }
  const talkerId = raw.senderId
    || (raw.direction === "outgoing"
      ? selfId
      : raw.summary?.kind === "pat" && raw.summary.fromId
        ? raw.summary.fromId
        : group ? selfId : raw.threadId || selfId);
  const base = {
    id: raw.id,
    mentionIdList,
    talkerId,
    text: raw.body ?? "",
    timestamp: raw.createdAt ? Math.floor(Date.parse(raw.createdAt) / 1000) : 0,
    type: messageType(raw),
  };
  return group
    ? { ...base, roomId: raw.threadId }
    : { ...base, listenerId: raw.direction === "outgoing" ? raw.threadId : selfId };
}

export function mapLocation(raw: NativeMessage): PUPPET.payloads.Location {
  if (!raw.location) throw new Error("agent-wechat: message has no location card");
  return {
    accuracy: raw.location.scale ?? 0,
    address: raw.location.address ?? "",
    latitude: raw.location.latitude,
    longitude: raw.location.longitude,
    name: raw.location.name ?? "",
  };
}

export function buildTextSend(
  threadId: string,
  text: string,
  mentionIdList?: string[],
  lookupNames?: (id: string) => string[],
): Record<string, unknown> {
  if (!mentionIdList?.length) return { kind: "text", text, threadId };
  if (mentionIdList.includes("notify@all")) {
    if (mentionIdList.some(id => id !== "notify@all")) {
      throw new Error("agent-wechat: mention-all cannot be combined with individual mentions");
    }
    for (const token of [ "@所有人\u2005", "@all\u2005" ]) {
      const start = text.indexOf(token);
      if (start >= 0) {
        return { kind: "text", mentions: { all: true, positions: [ { end: start + token.length, index: 0, start } ] }, text, threadId };
      }
    }
    for (const prefix of [ "@所有人 ", "@all " ]) {
      if (text.startsWith(prefix)) {
        const updated = `${prefix.slice(0, -1)}\u2005${text.slice(prefix.length)}`;
        return { kind: "text", mentions: { all: true, positions: [ { end: prefix.length, index: 0, start: 0 } ] }, text: updated, threadId };
      }
    }
    return { kind: "text", mentions: { all: true }, text, threadId };
  }

  const userIds = [ ...new Set(mentionIdList) ];
  let currentText = text;
  let cursor = 0;
  const positions: Array<{ end: number; index: number; start: number }> = [];
  for (const id of mentionIdList) {
    const labels = [ ...new Set((lookupNames?.(id) ?? []).filter(safeMentionLabel)) ].sort((a, b) => b.length - a.length);
    let bestStart = -1;
    let bestLabel = "";
    for (const label of labels) {
      const pos = currentText.indexOf(`@${label}`, cursor);
      if (pos >= 0 && (bestStart < 0 || pos < bestStart || (pos === bestStart && label.length > bestLabel.length))) {
        bestStart = pos;
        bestLabel = label;
      }
    }
    if (bestStart < 0) continue;
    const after = bestStart + 1 + bestLabel.length;
    const next = currentText[after];
    if (next === " ") {
      currentText = `${currentText.slice(0, after)}\u2005${currentText.slice(after + 1)}`;
    } else if (next !== "\u2005") {
      currentText = `${currentText.slice(0, after)}\u2005${currentText.slice(after)}`;
    }
    const end = after + 1;
    positions.push({ end, index: userIds.indexOf(id), start: bestStart });
    cursor = end;
  }

  if (coversAll(positions, userIds.length)) {
    return { kind: "text", mentions: { positions, userIds }, text: currentText, threadId };
  }

  const scanned: Array<{ end: number; index: number; start: number }> = [];
  const pattern = /@([^\u2005\r\n]{1,1024})\u2005/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const label = match[1];
    if (label && safeMentionLabel(label)) {
      const id = mentionIdList[scanned.length];
      if (id !== undefined) scanned.push({ end: match.index + match[0].length, index: userIds.indexOf(id), start: match.index });
    }
  }
  if (scanned.length === mentionIdList.length && coversAll(scanned, userIds.length)) {
    return { kind: "text", mentions: { positions: scanned, userIds }, text, threadId };
  }
  return { kind: "text", mentions: { userIds }, text, threadId };
}

export function mapContact(raw: NativeContact): PUPPET.payloads.Contact {
  return {
    alias: raw.remark ?? "",
    avatar: "",
    city: raw.region?.city ?? undefined,
    friend: raw.relation === "friend",
    gender: raw.gender === "male" ? PUPPET.types.ContactGender.Male : raw.gender === "female" ? PUPPET.types.ContactGender.Female : PUPPET.types.ContactGender.Unknown,
    handle: raw.alias ?? undefined,
    id: raw.id,
    name: nonEmpty(raw.nickname, raw.displayName, raw.username),
    phone: [],
    province: raw.region?.province ?? undefined,
    signature: raw.signature ?? undefined,
    star: raw.starred,
    type: raw.username.startsWith("gh_") ? PUPPET.types.Contact.Official : raw.username.endsWith("@openim") ? PUPPET.types.Contact.Corporation : PUPPET.types.Contact.Individual,
    weixin: raw.alias ?? undefined,
  };
}

export function mapRoom(raw: NativeGroup, memberIdList: string[]): PUPPET.payloads.Room {
  return { adminIdList: raw.administratorIds ?? [], id: raw.id, memberIdList, ownerId: raw.ownerId ?? undefined, topic: nonEmpty(raw.name, raw.displayName, raw.id) };
}

export function mapRoomMember(raw: NativeGroupMember): PUPPET.payloads.RoomMember {
  return { avatar: "", id: raw.username, name: nonEmpty(raw.nickname, raw.displayName, raw.username), roomAlias: raw.roomDisplayName || undefined };
}

export function mapFriendship(raw: NativeContactRequest): PUPPET.payloads.Friendship {
  const base = { contactId: raw.peerId, hello: raw.message, id: raw.id, timestamp: raw.updatedAt };
  if (raw.isContact) return { ...base, type: PUPPET.types.Friendship.Confirm };
  if (raw.direction === "incoming") return { ...base, ticket: raw.version, type: PUPPET.types.Friendship.Receive };
  return { ...base, type: PUPPET.types.Friendship.Verify };
}

export function unsupported(capability: string): never {
  throw new Error(`agent-wechat: ${capability} is unsupported`);
}
