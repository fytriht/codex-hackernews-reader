const openDelayMs = 3_000;

export function followupOpenDeadline() {
  return Date.now() + openDelayMs;
}

export async function waitToOpenFollowup(deadline) {
  // Time spent returning the receipt to Reader counts toward the delay.
  const remaining = Math.min(openDelayMs, deadline - Date.now());
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
}
