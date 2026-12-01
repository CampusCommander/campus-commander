/**
 * The age text of Fleet Status (composition choice 14): an age under two days reads in hours,
 * and a longer age reads in days. One hour reads `1 hour ago`.
 */
export function fleetAge(iso: string | null, now = Date.now()): string {
  if (!iso) return 'Never';
  const instant = Date.parse(iso);
  if (!Number.isFinite(instant)) return 'Never';
  const seconds = Math.max(0, Math.round((now - instant) / 1000));
  if (seconds < 60) return 'Just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60)
    return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours <= 48) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.round(hours / 24);
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}
