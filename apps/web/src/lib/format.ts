export const money = (n: number): string =>
  n >= 100 ? `$${Math.round(n).toLocaleString("en-US")}` : `$${n.toFixed(2)}`;

/**
 * "45m", "2h 5m", "1d 3h". Rounds to whole minutes before it splits them into hours and days, so a
 * fraction just under an hour carries into it: 119.5 is "2h", not "1h 60m".
 */
export function minutes(m: number): string {
  const total = Math.round(m);
  if (total < 60) return `${total}m`;
  const h = Math.floor(total / 60);
  const rest = total % 60;
  if (h < 24) return rest ? `${h}h ${rest}m` : `${h}h`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "2h ago" for the past, "in 22h" for the future */
export function relative(at: number, now: number): string {
  const d = at - now;
  const m = Math.round(Math.abs(d) / 60_000);
  const text = m < 1 ? "now" : minutes(m);
  if (text === "now") return "just now";
  return d < 0 ? `${text} ago` : `in ${text}`;
}

export const clock = (at: number): string =>
  new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
