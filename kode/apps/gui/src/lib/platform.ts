export function isWindowsUserAgent(userAgent: string): boolean {
  return /Windows/i.test(userAgent)
}

/**
 * macOS uses the native mouse monitor for island dismissal, so focus loss
 * (native popups such as the `datetime-local` picker) must not collapse it.
 */
export function isMacPlatform(userAgent: string): boolean {
  return /Mac/i.test(userAgent) && !/Windows|Android|iPhone|iPad/i.test(userAgent)
}
