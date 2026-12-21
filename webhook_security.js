import twilio from "twilio";

/**
 * Trust checks for everything that arrives from the internet.
 *
 * The webhook URL is public (it has to be: Twilio calls it), so a request is
 * only believed if Twilio signed it. Media URLs come from inside that request,
 * so Twilio credentials are only ever sent to Twilio's own API host.
 */

const MEDIA_HOST = "api.twilio.com";
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;

/**
 * Express middleware. Twilio signs each request with the account's auth token
 * over the exact public URL plus the form fields; anyone without the token
 * can't produce a valid X-Twilio-Signature. Fails closed: with no token, URL
 * or owner number configured, nothing is accepted.
 */
export function requireTwilioOwner({ authToken, publicUrl, ownerNumber }) {
  return (req, res, next) => {
    if (!authToken || !publicUrl || !ownerNumber) {
      return res.status(503).send("webhook not configured");
    }
    const signature = req.get("X-Twilio-Signature") || "";
    if (!twilio.validateRequest(authToken, signature, publicUrl, req.body || {})) {
      return res.status(403).send("invalid signature");
    }
    // A real Twilio message, but from a stranger: they don't get to talk to the agent.
    if (req.body.From !== ownerNumber) {
      return res.status(403).send("unknown sender");
    }
    next();
  };
}

/** True only for https URLs on Twilio's API host, default port, no embedded login. */
export function isTwilioMediaUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" && url.hostname === MEDIA_HOST && url.port === "" && !url.username && !url.password
  );
}

/**
 * Downloads one media item. `http` is axios (injected so tests need no network).
 * Twilio answers with a redirect to its file CDN. That hop is made by hand,
 * without credentials, so they can't follow the redirect to another host.
 */
export async function fetchTwilioMedia(http, mediaUrl, { accountSid, authToken }) {
  if (!isTwilioMediaUrl(mediaUrl)) throw new Error("media URL is not on Twilio's API host");
  const base = {
    responseType: "arraybuffer",
    timeout: 15000,
    maxRedirects: 0,
    maxContentLength: MAX_MEDIA_BYTES,
  };
  const first = await http.get(mediaUrl, {
    ...base,
    auth: { username: accountSid, password: authToken },
    validateStatus: (s) => s >= 200 && s < 400,
  });
  if (first.status < 300) return first.data;

  const next = new URL(first.headers.location, mediaUrl);
  if (next.protocol !== "https:") throw new Error("media redirect is not https");
  return (await http.get(next.href, base)).data;
}
