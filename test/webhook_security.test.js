import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import twilio from "twilio";
import { fetchTwilioMedia, isTwilioMediaUrl, requireTwilioOwner } from "../webhook_security.js";

const authToken = "test-token-not-real";
const accountSid = "test-sid-not-real";
const publicUrl = "https://agent.example.com/incoming";
const ownerNumber = "whatsapp:+15550100001";
const owner = { From: ownerNumber, Body: "hello", NumMedia: "0" };

/** Posts a form to a real Express app; returns the status and what got through. */
async function post(form, { signature, config = { authToken, publicUrl, ownerNumber } } = {}) {
  const accepted = [];
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.post("/incoming", requireTwilioOwner(config), (req, res) => {
    accepted.push(req.body);
    res.sendStatus(200);
  });
  const server = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/incoming`, {
      method: "POST",
      headers: signature === undefined ? {} : { "X-Twilio-Signature": signature },
      body: new URLSearchParams(form),
    });
    return { status: res.status, accepted };
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
}
const sign = (form, token = authToken) => twilio.getExpectedTwilioSignature(token, publicUrl, form);

test("a signed message from the owner is accepted", async () => {
  const r = await post(owner, { signature: sign(owner) });
  assert.equal(r.status, 200);
  assert.equal(r.accepted.length, 1);
});

test("unsigned, wrongly signed and altered messages are refused", async () => {
  const altered = { ...owner, NumMedia: "1", MediaUrl0: "https://attacker.example.net/x", MediaContentType0: "image/png" };
  for (const [form, signature] of [[owner, undefined], [owner, sign(owner, "wrong")], [altered, sign(owner)]]) {
    const r = await post(form, { signature });
    assert.equal(r.status, 403);
    assert.equal(r.accepted.length, 0);
  }
});

test("a genuine Twilio message from a stranger is refused", async () => {
  const form = { ...owner, From: "whatsapp:+15550100002" };
  assert.equal((await post(form, { signature: sign(form) })).status, 403);
});

test("missing configuration refuses everything", async () => {
  for (const key of ["authToken", "publicUrl", "ownerNumber"]) {
    const config = { authToken, publicUrl, ownerNumber, [key]: undefined };
    assert.equal((await post(owner, { signature: sign(owner), config })).status, 503);
  }
});

test("only Twilio's API host counts as a media URL", () => {
  assert.ok(isTwilioMediaUrl("https://api.twilio.com/2010-04-01/Accounts/x/Media/y"));
  for (const bad of [
    "http://api.twilio.com/x", "https://attacker.example.net/x", "https://api.twilio.com.attacker.example.net/x",
    "https://api.twilio.com@attacker.example.net/x", "https://api.twilio.com:8443/x", "http://169.254.169.254/", "nope", undefined,
  ]) assert.equal(isTwilioMediaUrl(bad), false, String(bad));
});

test("credentials never reach another host, by URL or by redirect", async () => {
  const seen = [];
  const http = {
    async get(url, opts) {
      seen.push({ host: new URL(url).hostname, auth: opts.auth });
      assert.equal(opts.maxRedirects, 0);
      return new URL(url).hostname === "api.twilio.com"
        ? { status: 307, headers: { location: "https://cdn.example.net/file" } }
        : { status: 200, headers: {}, data: Buffer.from("img") };
    },
  };
  await assert.rejects(fetchTwilioMedia(http, "https://attacker.example.net/x.png", { accountSid, authToken }));
  assert.equal(seen.length, 0); // no request was made at all

  assert.equal((await fetchTwilioMedia(http, "https://api.twilio.com/m", { accountSid, authToken })).toString(), "img");
  assert.deepEqual(seen, [
    { host: "api.twilio.com", auth: { username: accountSid, password: authToken } },
    { host: "cdn.example.net", auth: undefined },
  ]);
});
