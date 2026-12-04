const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Guards commands that delete data. A hosted connection string left in the environment
 * must never get a production database dropped or a shared Redis emptied.
 */
export function assertLocal(action: string, urls: string[]): void {
  for (const url of urls) {
    const { hostname } = new URL(url);
    if (!LOCAL_HOSTS.has(hostname)) {
      // The host only: never print a connection string, it contains the password.
      throw new Error(`${action} deletes data and only runs against this computer, not ${hostname}`);
    }
  }
}
