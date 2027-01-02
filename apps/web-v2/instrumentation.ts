/**
 * Next.js calls this once per server process. The web dashboard daemon rotates
 * the log file its service manager redirects it into, like the other daemons.
 */
export async function register(): Promise<void> {
  // The import must sit inside this condition so the edge build drops it.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startServiceLogRotation } = await import('@coodra/shared/log-rotation');
    startServiceLogRotation(process.env);
  }
}
