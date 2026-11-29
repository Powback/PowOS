// Find my through the account (shell/ui/shared/findmy.ts): which signed-in devices get Ring / Locate, and the words for
// an ask that's on its way. node --test shell/test/findmy.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { canFindMy, pendingWords } from "../ui/shared/findmy.ts";

test("Ring / Locate: another Android phone of the account, never this one, a test device, a removed one or a desktop", () => {
  assert.equal(canFindMy({ id: "s25", kind: "phone", platform: "android (SM-S931B)" }), true);
  assert.equal(canFindMy({ id: "tab", kind: "tablet" }), true);
  assert.equal(canFindMy({ id: "x", kind: "", platform: "Android 16" }), true);
  assert.equal(canFindMy({ id: "fold", kind: "phone", self: true }), false);
  assert.equal(canFindMy({ id: "probe", kind: "test", platform: "android" }), false);
  assert.equal(canFindMy({ id: "old", kind: "phone", revoked: 1 }), false);
  assert.equal(canFindMy({ id: "desk", kind: "desktop", platform: "bazzite" }), false);
});

test("an ask not answered yet says it's on its way", () => {
  assert.match(pendingWords("ring"), /rings when it next checks in/);
  assert.match(pendingWords("locate"), /answers when it next checks in/);
});
