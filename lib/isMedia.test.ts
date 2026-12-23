/**
 * Assertion suite for lib/isMedia.ts. Run with `npm run test:local`.
 * parseIsMedia must behave exactly like the original relay-chunk regex
 * `/ismedia\s*=\s*true/i` applied to `header || ""`.
 */
import { parseIsMedia } from "./isMedia";

let fails = 0;
function eq(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) { fails++; console.log(`FAIL ${label}\n  got      ${a}\n  expected ${e}`); }
  else console.log(`ok   ${label}`);
}

const original = (h: string | null | undefined) => /ismedia\s*=\s*true/i.test(h || "");

const cases: [string, string | null | undefined, boolean][] = [
  ["absent (null)", null, false],
  ["absent (undefined)", undefined, false],
  ["empty", "", false],
  ["IsMedia=true", "attachment; filename=chunk0; IsMedia=true", true],
  ["IsMedia=false", "attachment; filename=chunk0; IsMedia=false", false],
  ["lowercase", "attachment; ismedia=true", true],
  ["uppercase", "attachment; ISMEDIA=TRUE", true],
  ["mixed case value", "IsMedia=True", true],
  ["spaces around =", "attachment; IsMedia = true", true],
  ["tab around =", "IsMedia\t=\ttrue", true],
  ["no IsMedia param", "attachment; filename=chunk0.bin", false],
  ["quoted value not matched", 'IsMedia="true"', false],
  ["trueish prefix matches (regex has no boundary)", "IsMedia=trueish", true],
  ["false then true elsewhere", "IsMedia=false; x=IsMedia=true", true],
];

for (const [label, h, expected] of cases) {
  eq(label, parseIsMedia(h), expected);
  eq(`${label} == original regex`, parseIsMedia(h), original(h));
}

console.log(fails ? `\n${fails} FAILED (isMedia)` : "\nall isMedia tests passed");
if (fails) process.exit(1);
