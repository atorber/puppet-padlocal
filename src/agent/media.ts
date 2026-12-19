import { FileBox, type FileBoxInterface } from "file-box";
import type { AgentClient } from "./client.js";
import type { MediaAsset, MediaJob, MediaVariant, NativeMediaAssets } from "./types.js";

/** Fetch only a verified requested representation, and preserve unavailable outcomes. */
export async function messageMedia(client: AgentClient, messageId: string, quality: MediaVariant = "best"): Promise<FileBoxInterface> {
  const resource = `messages/${encodeURIComponent(messageId)}`;
  const listed = await client.get<NativeMediaAssets>(client.path(`${resource}/media`));
  let asset = chooseAsset(listed.items, quality);
  if (!asset) throw new Error(`agent-wechat: no ${quality} media for message ${messageId}`);
  if (asset.state !== "available") {
    if ([ "expired", "unsupported" ].includes(asset.state)) throw new Error(`agent-wechat: media ${asset.id} is ${asset.state}: ${asset.reason ?? ""}`);
    const job = await client.request<MediaJob>(client.path(`${resource}/media-transfers`), { body: { assetId: asset.id, messageId, quality }, method: "POST" });
    await client.waitJob(job);
    asset = await client.get<MediaAsset>(client.path(`media/${encodeURIComponent(asset.id)}`));
  }
  if (asset.state !== "available" || !asset.contentUrl) throw new Error(`agent-wechat: media ${asset.id} has no verified bytes`);
  if (quality !== "best" && asset.actualVariant !== quality) throw new Error(`agent-wechat: requested ${quality} media, received ${asset.actualVariant ?? "unknown"}`);
  // Use a fixed account-scoped route rather than trusting a content URL from a payload.
  const bytes = await client.bytes(client.path(`media/${encodeURIComponent(asset.id)}/content`));
  const file = FileBox.fromBuffer(bytes, asset.filename ?? `message-${encodeURIComponent(messageId)}.${extension(asset.contentType)}`);
  file.metadata = { actualVariant: asset.actualVariant, assetId: asset.id, contentType: asset.contentType };
  return file;
}

export function chooseAsset(assets: MediaAsset[], quality: MediaVariant): MediaAsset | undefined {
  if (quality !== "best") return assets.find(asset => asset.variant === quality || asset.actualVariant === quality);
  return [ ...assets ].sort((a, b) => stateTier(a.state) - stateTier(b.state) || rank(a) - rank(b))[0];
}
function stateTier(state: string): number {
  if (state === "available") return 0;
  if (state === "expired" || state === "unsupported") return 2;
  return 1;
}
function rank(asset: MediaAsset): number {
  const order = [ "original", "normal", "encoded", "standard", "best", "thumbnail" ];
  const index = order.indexOf(asset.variant);
  return index < 0 ? 4 : index;
}
function extension(type: string | null): string {
  switch (type?.split(";")[0]) {
    case "image/jpeg": return "jpg";
    case "image/png": return "png";
    case "image/gif": return "gif";
    case "video/mp4": return "mp4";
    case "audio/silk": return "silk";
    case "audio/mpeg": return "mp3";
    case "audio/ogg": return "ogg";
    default: return "bin";
  }
}
