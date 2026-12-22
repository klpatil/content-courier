/**
 * Assertion suite for lib/localHost.ts. No test framework — run with
 * `npm run test:local`. DNS is always faked via the injected `lookup`.
 */
import * as L from "./localHost";
import type { LookupFn } from "./localHost";

let fails = 0;
function eq(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) { fails++; console.log(`FAIL ${label}\n  got      ${a}\n  expected ${e}`); }
  else console.log(`ok   ${label}`);
}

const ON = { ENABLE_LOCAL_TARGET: "true" };
const loop4: LookupFn = async () => [{ address: "127.0.0.1", family: 4 }];
const loopBoth: LookupFn = async () => [
  { address: "127.0.0.1", family: 4 },
  { address: "::1", family: 6 },
];
const fixed = (...addrs: string[]): LookupFn => async () =>
  addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
const nxdomain: LookupFn = async () => { throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); };
let lookupCalls = 0;
const counting: LookupFn = async (h) => { lookupCalls++; return loop4(h); };

async function ok(label: string, raw: string, expected: string, opts: Parameters<typeof L.normalizeLocalHost>[1]) {
  try { eq(label, await L.normalizeLocalHost(raw, opts), expected); }
  catch (e) { eq(label, `threw: ${(e as Error).message}`, expected); }
}
async function rejects(label: string, raw: string, opts: Parameters<typeof L.normalizeLocalHost>[1], mustInclude: string) {
  try {
    const r = await L.normalizeLocalHost(raw, opts);
    eq(label, `resolved: ${r}`, `throws containing "${mustInclude}"`);
  } catch (e) {
    const m = (e as Error).message;
    eq(label, m.includes(mustInclude) ? "threw ok" : `threw: ${m}`, "threw ok");
  }
}

(async () => {
  // --- isHostedPlatform / localTargetsEnabled
  eq("hosted: empty env", L.isHostedPlatform({}), false);
  for (const v of ["VERCEL", "NETLIFY", "AWS_LAMBDA_FUNCTION_NAME", "WEBSITE_INSTANCE_ID", "K_SERVICE", "RENDER", "FLY_APP_NAME", "RAILWAY_ENVIRONMENT"]) {
    eq(`hosted: ${v}`, L.isHostedPlatform({ [v]: "1" }), true);
  }
  eq("hosted: empty string ignored", L.isHostedPlatform({ VERCEL: "" }), false);
  eq("enabled: flag true", L.localTargetsEnabled(ON), true);
  eq("enabled: flag TRUE (case-insensitive)", L.localTargetsEnabled({ ENABLE_LOCAL_TARGET: "TRUE" }), true);
  eq("enabled: flag missing", L.localTargetsEnabled({}), false);
  eq("enabled: flag 1 is not true", L.localTargetsEnabled({ ENABLE_LOCAL_TARGET: "1" }), false);
  eq("enabled: kill switch on hosted", L.localTargetsEnabled({ ...ON, VERCEL: "1" }), false);

  // --- allowedLocalSuffixes
  eq("suffixes default", L.allowedLocalSuffixes({}), [".localhost"]);
  eq("suffixes custom", L.allowedLocalSuffixes({ ALLOWED_LOCAL_HOST_SUFFIXES: " .localhost , .test " }), [".localhost", ".test"]);
  eq("suffixes blank -> default", L.allowedLocalSuffixes({ ALLOWED_LOCAL_HOST_SUFFIXES: "  " }), [".localhost"]);

  // --- isLoopbackAddress
  for (const ip of ["127.0.0.1", "127.255.255.254", "127.1.2.3", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::ffff:7f00:1", "[::1]"]) {
    eq(`loopback yes ${ip}`, L.isLoopbackAddress(ip), true);
  }
  for (const ip of ["10.0.0.1", "169.254.169.254", "192.168.1.10", "172.17.0.1", "0.0.0.0", "::", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "fe80::1", "128.0.0.1", "127.0.0.256", "127.0.0", "localhost", "", "::2", "1::1"]) {
    eq(`loopback no ${JSON.stringify(ip)}`, L.isLoopbackAddress(ip), false);
  }

  // --- normalizeLocalHost: passes
  await ok("bare host", "xmcloudcm.localhost", "https://xmcloudcm.localhost", { env: ON, lookup: loop4 });
  await ok("https url with path+query discarded", "https://xmcloudcm.localhost/sitecore/shell?x=1", "https://xmcloudcm.localhost", { env: ON, lookup: loop4 });
  await ok("subdomain", "a.xmcloudcm.localhost", "https://a.xmcloudcm.localhost", { env: ON, lookup: loop4 });
  await ok("mixed case host lowered", "XMCloudCM.LocalHost", "https://xmcloudcm.localhost", { env: ON, lookup: loop4 });
  await ok("explicit port kept", "https://xmcloudcm.localhost:8443/", "https://xmcloudcm.localhost:8443", { env: ON, lookup: loop4 });
  await ok("v4 + v6 loopback", "xmcloudcm.localhost", "https://xmcloudcm.localhost", { env: ON, lookup: loopBoth });
  await ok("custom suffix", "cm.mysite.test", "https://cm.mysite.test", { env: { ...ON, ALLOWED_LOCAL_HOST_SUFFIXES: ".test" }, lookup: loop4 });

  // --- normalizeLocalHost: failures
  await rejects("disabled: mentions flag", "xmcloudcm.localhost", { env: {}, lookup: loop4 }, "ENABLE_LOCAL_TARGET=true");
  await rejects("disabled: mentions .env.local", "xmcloudcm.localhost", { env: {}, lookup: loop4 }, ".env.local");
  await rejects("disabled: mentions restart", "xmcloudcm.localhost", { env: {}, lookup: loop4 }, "restart");
  await rejects("hosted kill switch: distinct message", "xmcloudcm.localhost", { env: { ...ON, VERCEL: "1" }, lookup: loop4 }, "hosted platform");
  await rejects("hosted kill switch: netlify", "xmcloudcm.localhost", { env: { ...ON, NETLIFY: "true" }, lookup: loop4 }, "hosted platform");
  await rejects("invalid url", "https://", { env: ON, lookup: loop4 }, "Invalid host");
  await rejects("http rejected", "http://xmcloudcm.localhost", { env: ON, lookup: loop4 }, "https");
  await rejects("label boundary: evil-localhost.com", "evil-localhost.com", { env: ON, lookup: loop4 }, "not in the local allowlist");
  await rejects("label boundary: xlocalhost", "xlocalhost", { env: ON, lookup: loop4 }, "not in the local allowlist");
  await rejects("label boundary: localhost.evil.com", "localhost.evil.com", { env: ON, lookup: loop4 }, "not in the local allowlist");
  await rejects("bare localhost not a subdomain of .localhost", "localhost", { env: ON, lookup: loop4 }, "not in the local allowlist");
  await rejects("cloud host rejected", "xmc-org-proj-env.sitecorecloud.io", { env: ON, lookup: loop4 }, "not in the local allowlist");
  await rejects("raw IP rejected", "127.0.0.1", { env: ON, lookup: loop4 }, "not in the local allowlist");
  await rejects("dns failure: hosts-file hint", "xmcloudcm.localhost", { env: ON, lookup: nxdomain }, "127.0.0.1 xmcloudcm.localhost");
  await rejects("dns empty result", "xmcloudcm.localhost", { env: ON, lookup: fixed() }, "hosts file");
  await rejects("resolves to LAN", "xmcloudcm.localhost", { env: ON, lookup: fixed("10.0.0.5") }, "non-loopback");
  await rejects("resolves to metadata", "xmcloudcm.localhost", { env: ON, lookup: fixed("169.254.169.254") }, "non-loopback");
  await rejects("any non-loopback fails (mixed)", "xmcloudcm.localhost", { env: ON, lookup: fixed("127.0.0.1", "192.168.0.2") }, "192.168.0.2");
  await rejects("mapped non-loopback v6", "xmcloudcm.localhost", { env: ON, lookup: fixed("::ffff:10.0.0.1") }, "non-loopback");
  await rejects("0.0.0.0 rejected", "xmcloudcm.localhost", { env: ON, lookup: fixed("0.0.0.0") }, "non-loopback");

  // Validation order: no DNS lookup before the cheap checks pass.
  lookupCalls = 0;
  await rejects("disabled skips lookup", "xmcloudcm.localhost", { env: {}, lookup: counting }, "ENABLE_LOCAL_TARGET");
  await rejects("bad suffix skips lookup", "evil.com", { env: ON, lookup: counting }, "allowlist");
  eq("no lookups made for early rejections", lookupCalls, 0);

  // CSRF guard for local routes.
  const H = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });
  const J = { "content-type": "application/json", host: "localhost:3000" };
  eq("csrf: same-origin browser POST ok", L.crossSiteReason(H({ ...J, "sec-fetch-site": "same-origin", origin: "http://localhost:3000" })), null);
  eq("csrf: json with charset ok", L.crossSiteReason(H({ ...J, "content-type": "application/json; charset=utf-8" })), null);
  eq("csrf: non-browser (no origin/sec-fetch) ok", L.crossSiteReason(H(J)), null);
  eq("csrf: text/plain no-cors rejected", L.crossSiteReason(H({ host: "localhost:3000", "content-type": "text/plain;charset=UTF-8", "sec-fetch-site": "cross-site", origin: "https://evil.example" })) !== null, true);
  eq("csrf: missing content-type rejected", L.crossSiteReason(H({ host: "localhost:3000" })) !== null, true);
  eq("csrf: cross-site fetch metadata rejected", L.crossSiteReason(H({ ...J, "sec-fetch-site": "cross-site" })) !== null, true);
  eq("csrf: same-site (other port) rejected", L.crossSiteReason(H({ ...J, "sec-fetch-site": "same-site" })) !== null, true);
  eq("csrf: foreign Origin rejected", L.crossSiteReason(H({ ...J, origin: "https://evil.example" })) !== null, true);
  eq("csrf: other-port Origin rejected", L.crossSiteReason(H({ ...J, origin: "http://localhost:4000" })) !== null, true);
  eq("csrf: null Origin rejected", L.crossSiteReason(H({ ...J, origin: "null" })) !== null, true);

  console.log(fails ? `\n${fails} FAILED (localHost)` : "\nall localHost tests passed");
  if (fails) process.exit(1);
})();
