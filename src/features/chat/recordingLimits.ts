/** Plaintext recording budgets; keep transport and server caps synchronized. */
export const RECORDING_LIMITS = {
  voice: {seconds:600, maxBytes:8*1024*1024},
  video: {seconds:90, maxBytes:50*1024*1024},
} as const;