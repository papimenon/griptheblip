/** The browser features sharing uses; every one of them may be missing (insecure context, old browser, privacy settings). */
export interface ShareEnv {
  share?: (data: { title: string; text: string; url: string }) => Promise<void>;
  clipboard?: { writeText(text: string): Promise<void> };
}

/**
 * Share a result: the native share sheet if there is one, else the clipboard, else show the text so it can be copied by
 * hand. Never throws, whichever of those APIs is missing or refuses (some throw synchronously).
 * Returns the message to show, or '' when the share sheet took over.
 */
export async function shareResult(text: string, url: string, env: ShareEnv): Promise<string> {
  const full = `${text} ${url}`;
  if (typeof env.share === 'function') {
    try {
      await env.share({ title: 'Grip the Blip', text, url });
    } catch {
      /* dismissed or refused: nothing to show */
    }
    return '';
  }
  try {
    if (!env.clipboard) return full;
    await env.clipboard.writeText(full);
    return 'Copied. Paste it anywhere.';
  } catch {
    return full;
  }
}
