/**
 * Assertion suite for the PURE helpers in lib/cliPush.ts (no spawning, no disk).
 * Run with `npm run test:local`.
 */
import * as C from "./cliPush";

let fails = 0;
function eq(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) { fails++; console.log(`FAIL ${label}\n  got      ${a}\n  expected ${e}`); }
  else console.log(`ok   ${label}`);
}

// --- namespace / endpoint / module file name -----------------------------------------
eq("ns plain", C.isValidNamespace("ContentCourier.Run-1a2b"), true);
eq("ns wildcard", C.isValidNamespace("Content*"), false);
eq("ns space", C.isValidNamespace("a b"), false);
eq("ns shell meta", C.isValidNamespace("a;rm -rf"), false);
eq("ns leading dash (looks like a flag)", C.isValidNamespace("-i"), false);
eq("ns dotdot", C.isValidNamespace("a..b"), false);
eq("ns empty", C.isValidNamespace(""), false);
eq("ns non-string", C.isValidNamespace(42), false);
eq("endpoint default", C.isValidEndpointName("default"), true);
eq("endpoint flag", C.isValidEndpointName("--what-if"), false);
eq("endpoint quote", C.isValidEndpointName('x"y'), false);
eq("module file ok", C.isValidModuleFileName("ContentCourier.Run.module.json"), true);
eq("module file wrong ext", C.isValidModuleFileName("x.json"), false);
eq("module file with dir", C.isValidModuleFileName("a/x.module.json"), false);

// --- relPath containment ---------------------------------------------------------------
eq("rel ok", C.isSafeRelPath("items/content-courier/Home/Data-migrate.yml"), true);
eq("rel backslash ok", C.isSafeRelPath("items\\a\\b.yml"), true);
eq("rel dotdot", C.isSafeRelPath("items/../../sitecore.json"), false);
eq("rel leading dotdot", C.isSafeRelPath("../x.yml"), false);
eq("rel backslash dotdot", C.isSafeRelPath("items\\..\\..\\x.yml"), false);
eq("rel absolute posix", C.isSafeRelPath("/etc/passwd"), false);
eq("rel absolute win", C.isSafeRelPath("C:\\Windows\\x.yml"), false);
eq("rel drive relative", C.isSafeRelPath("C:x.yml"), false);
eq("rel UNC", C.isSafeRelPath("\\\\server\\share\\x.yml"), false);
eq("rel empty segment", C.isSafeRelPath("items//x.yml"), false);
eq("rel dot segment", C.isSafeRelPath("./x.yml"), false);
eq("rel NUL", C.isSafeRelPath("x\0.yml"), false);
eq("rel colon (ADS)", C.isSafeRelPath("x.yml:stream"), false);
eq("rel trailing dot segment", C.isSafeRelPath("items/foo./x.yml"), false);
eq("rel space in name ok", C.isSafeRelPath("items/Home/Back To Top.yml"), true);

// --- ANSI + redaction ------------------------------------------------------------------
eq("strip ansi", C.stripAnsi("\u001b[32m[master] [A]\u001b[0m /x"), "[master] [A] /x");
const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.c2lnbmF0dXJlLXZhbHVl";
eq("redact jwt", C.redactSecrets(`token ${jwt} end`), "token [REDACTED-JWT] end");
eq("redact bearer", C.redactSecrets("Authorization: Bearer abcdef0123456789xyz"), "Authorization: Bearer [REDACTED]");
eq("redact json token", C.redactSecrets('{"accessToken":"s3cr3tvalue","host":"x"}'), '{"accessToken":"[REDACTED]","host":"x"}');
eq("redact refresh_token=", C.redactSecrets("refresh_token=abc123def"), "refresh_token=[REDACTED]");
eq("redact client_secret", C.redactSecrets("client_secret: hunter2"), "client_secret: [REDACTED]");
eq("redact leaves item lines", C.redactSecrets("[master] [A] /sitecore/content/x (0c17eaa2-1152-47b8-927f-b3efadf2bc3b)"),
  "[master] [A] /sitecore/content/x (0c17eaa2-1152-47b8-927f-b3efadf2bc3b)");

// --- user.json parsing: names/hosts only, never tokens ---------------------------------
const userJson = JSON.stringify({
  endpoints: {
    xmCloud: { allowWrite: false, host: "https://xmclouddeploy-api.sitecorecloud.io/", accessToken: "SECRET-A", refreshToken: "SECRET-R" },
    default: { ref: "xmcloud", allowWrite: true, host: "https://xmcloudcm.localhost", variables: {} },
    readonlyLocal: { allowWrite: false, host: "https://xmcloudcm.localhost" },
  },
  defaultEndpoint: "default",
});
const eps = C.parseUserJsonEndpoints("\uFEFF" + userJson);
eq("user.json endpoint names", eps.map((e) => e.name), ["xmCloud", "default", "readonlyLocal"]);
eq("user.json never leaks tokens", JSON.stringify(eps).includes("SECRET"), false);
eq("user.json garbage", C.parseUserJsonEndpoints("not json"), []);
eq("pick local default", C.pickLocalEndpoint(eps)?.name, "default");
eq("pick local trailing slash + case", C.pickLocalEndpoint(eps, "HTTPS://XMCloudCM.localhost/")?.name, "default");
eq("pick local none for other host", C.pickLocalEndpoint(eps, "https://other.localhost"), null);
eq("pick skips allowWrite=false", C.pickLocalEndpoint([eps[2]]), null);
eq("host compare no scheme", C.normalizeHostForCompare("xmcloudcm.localhost"), "https://xmcloudcm.localhost");
eq("isLocalhostHost yes", C.isLocalhostHost("https://xmcloudcm.localhost"), true);
eq("isLocalhostHost no", C.isLocalhostHost("https://xmclouddeploy-api.sitecorecloud.io/"), false);
eq("isLocalhostHost suffix trick", C.isLocalhostHost("https://evil-localhost.com"), false);

// --- module glob bases -----------------------------------------------------------------
eq("glob bases", C.moduleGlobBases(["authoring/items/**/*.module.json", "authoring/modules/**/*.module.json"]),
  ["authoring/items", "authoring/modules"]);
eq("glob bases skips non-recursive + wildcard prefixes", C.moduleGlobBases(["src/*.module.json", "src/*/x/**/*.module.json", "./a/**/*.module.json"]), ["a"]);
eq("glob bases rejects dotdot", C.moduleGlobBases(["../x/**/*.module.json"]), []);
eq("glob bases root", C.moduleGlobBases(["**/*.module.json"]), [""]);
eq("glob bases non-array", C.moduleGlobBases("x"), []);

// --- args (argument array, never a shell string) ---------------------------------------
eq("push args", C.buildPushArgs({ namespace: "CC.Run1", endpoint: "default", projectDir: "C:\\p", whatIf: true }),
  ["sitecore", "ser", "push", "-i", "CC.Run1", "-n", "default", "-c", "C:\\p", "--what-if"]);
eq("push args real", C.buildPushArgs({ namespace: "CC.Run1", endpoint: "default", projectDir: "C:\\p" }).includes("--what-if"), false);

// --- staging folder names --------------------------------------------------------------
eq("staging name roundtrip", C.isStagingFolderName(C.stagingFolderName("0123456789ab")), true);
eq("staging name rejects others", C.isStagingFolderName("content-courier-import"), false);

// --- output parsing (format captured from Sitecore CLI 6.0.23, --what-if) ---------------
const whatIfOut = [
  "What if mode is active. No changes will be made.",
  "Matched module configurations: ContentCourier.Probe",
  "",
  "[master] [A] /sitecore/content/content-courier-probe (0c17eaa2-1152-47b8-927f-b3efadf2bc3b)",
  "",
  "[master] Discovered 1 changes after evaluating 1 total items.",
  "",
  "[roles] Discovered 0 changes after evaluating role list.",
  "[users] Discovered 0 changes after evaluating user list.",
];
const p1 = C.parsePushOutput(whatIfOut);
eq("parse what-if counts", [p1.created, p1.updated, p1.deleted], [1, 0, 0]);
eq("parse what-if no errors", p1.errors, []);
eq("parse what-if modules", p1.matchedModules, ["ContentCourier.Probe"]);
eq("parse what-if no auth problem", p1.authProblem, false);

const mixed = C.parsePushOutput([
  "\u001b[33m[master] [U] /sitecore/content/a (1)\u001b[0m",
  "[master] [D] /sitecore/content/b (2)",
  "[master] [R] /sitecore/content/c (3)",
  "[master] [A] /sitecore/content/Tenant/Site/Home/404-Error (4)",
  "[master] Discovered 500 changes after evaluating 900 total items.",
]);
eq("parse mixed counts", [mixed.created, mixed.updated, mixed.deleted], [1, 2, 1]);
eq("parse '500 changes' / '404-Error' item are not errors", mixed.errors, []);

const noChanges = C.parsePushOutput(["[master] Discovered 0 changes after evaluating 1 total items."]);
eq("parse zero changes reports zeros", [noChanges.created, noChanges.updated, noChanges.deleted], [0, 0, 0]);
eq("parse nothing recognisable leaves counts undefined", C.parsePushOutput(["hello"]).created, undefined);

// Real (non what-if) push, captured live from CLI 6.0.23 against https://xmcloudcm.localhost.
const realOut = C.parsePushOutput([
  "Matched module configurations: ContentCourier.Probe",
  "[master] [A] /sitecore/content/content-courier-probe (0c17eaa2-1152-47b8-927f-b3efadf2bc3b)",
  "[master] Discovered 1 changes after evaluating 1 total items.",
  "[master] Applying changes...",
  "[master] [Batch 1] Item /sitecore/content/content-courier-probe {0c17eaa2-1152-47b8-927f-b3efadf2bc3b} with language: (en) in version: (1) doesn't have any fields.",
  "[master] Changes have been applied to Sitecore endpoint default (Host: https://xmcloudcm.localhost/, DB: master).",
  "[roles] Discovered 0 changes after evaluating role list.",
]);
eq("parse real counts", [realOut.created, realOut.updated, realOut.deleted], [1, 0, 0]);
eq("parse real applied", realOut.applied, true);
eq("parse real batch notice is a warning, not an error", [realOut.warnings?.length, realOut.errors.length], [1, 0]);
eq("parse what-if not applied", p1.applied, false);

// An item NAMED like an error must not turn a per-item notice into an error.
const g = "{0c17eaa2-1152-47b8-927f-b3efadf2bc3b}";
const namedError = C.parsePushOutput([
  `[master] [Batch 1] Item /sitecore/content/Site/Home/Error ${g} with language: (en) in version: (1) doesn't have any fields.`,
  `[master] [Batch 1] Item /sitecore/content/Site/500 Error Page ${g} with language: (en) in version: (1) doesn't have any fields.`,
  `[master] [Batch 1] Item /sitecore/content/Site/Failed Orders ${g} with language: (en) in version: (1) doesn't have any fields.`,
]);
eq("parse item named Error/Failed is a warning, not an error", [namedError.warnings?.length, namedError.errors.length], [3, 0]);
const realBatchError = C.parsePushOutput([
  `[master] [Batch 1] Item /sitecore/content/Site/Home ${g} failed to save: exception thrown`,
]);
eq("parse batch line with a real error outside the path is still an error", realBatchError.errors.length, 1);

const authOut =C.parsePushOutput(["What if mode is active. No changes will be made.", "Environment default was not defined. Use the login command to define it."]);
eq("parse env-not-defined is auth problem", authOut.authProblem, true);
eq("parse env-not-defined is an error", authOut.errors.length, 1);
eq("parse 401 status", C.parsePushOutput(["Response status code does not indicate success: 401 (Unauthorized)."]).authProblem, true);
eq("parse 'No errors' ignored", C.parsePushOutput(["No errors were detected."]).errors, []);
eq("parse own command echo ignored", C.parsePushOutput(["> dotnet sitecore ser push -i CC.Errors -n default"]).errors, []);
eq("parse exception line", C.parsePushOutput(["Unhandled exception. System.Exception: boom"]).errors.length, 1);
eq("parse error line redacted", C.parsePushOutput([`Error: bad token ${jwt}`]).errors, ["Error: bad token [REDACTED-JWT]"]);

if (fails) { console.log(`\n${fails} FAILED`); process.exit(1); }
console.log("\nall cliPush tests passed");
