/** Supplementary outputs never satisfy a required artifact or select a destination. */
const media = new Map([
  ["png", "image/png"],
  ["jpeg", "image/jpeg"],
  ["mp4", "video/mp4"],
  ["webm", "video/webm"],
  ["txt", "text/plain"],
  ["md", "text/markdown"],
  ["csv", "text/csv"],
]);
export const attachmentBytes = 8 * 1024 * 1024;
export const attachmentCount = 4;
export function attachmentFormat(type: string) {
  if (!type.startsWith("attachment/")) return;
  const extension = type.slice("attachment/".length);
  const mediaType = media.get(extension);
  if (mediaType) return { extension, mediaType };
}

/** Reject mismatched signatures. The sandbox cannot specify an arbitrary content type. */
export function matchesAttachment(type: string, data: Uint8Array): boolean {
  if (!data.length || data.length > attachmentBytes) return false;
  const starts = (...bytes: number[]) => bytes.every((b, i) => data[i] === b);
  switch (type) {
    case "attachment/png":
      return starts(137, 80, 78, 71, 13, 10, 26, 10);
    case "attachment/jpeg":
      return starts(255, 216, 255);
    case "attachment/webm":
      return starts(26, 69, 223, 163);
    case "attachment/mp4":
      return data.length >= 12 && new TextDecoder().decode(data.subarray(4, 8)) === "ftyp";
    default:
      if (!attachmentFormat(type)?.mediaType.startsWith("text/") || data.includes(0)) return false;
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(data);
        return true;
      } catch {
        return false;
      }
  }
}

/** An answer may name its own supplementary files. Never accept paths or implicit sharing. */
export function replyFiles(value: unknown) {
  if (!value || typeof value !== "object" || !("files" in value || "share" in value)) return;
  const { action, files, share } = value as Record<string, unknown>;
  if (
    action !== "answer" ||
    !Array.isArray(files) ||
    files.length > attachmentCount ||
    !Array.isArray(share) ||
    share.length > files.length ||
    new Set(share).size !== share.length ||
    share.some((n) => !files.includes(n))
  )
    return null;
  const outputs: { name: string; type: string }[] = [];
  for (const file of files) {
    if (typeof file !== "string") return null;
    const match = /^([a-z][a-z0-9_]{0,62})\.([a-z0-9]+)$/.exec(file);
    const name = match?.[1],
      type = `attachment/${match?.[2]}`;
    if (
      !name ||
      name === "transcript" ||
      name === "constructor" ||
      !attachmentFormat(type) ||
      outputs.some((o) => o.name === name)
    )
      return null;
    outputs.push({ name, type });
  }
  return { outputs, share: share.map((file: string) => file.slice(0, file.indexOf("."))) };
}
