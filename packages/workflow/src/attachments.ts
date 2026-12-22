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
