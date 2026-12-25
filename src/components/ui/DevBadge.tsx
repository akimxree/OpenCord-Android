export function DevBadge({ username }: { username?: string | null }) {
  if (username?.toLowerCase() !== 'akimxree') return null;
  return <span className="oc-dev-badge">DEV</span>;
}
