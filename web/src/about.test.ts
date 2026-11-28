import assert from "node:assert/strict";
import { test } from "node:test";
import { gmailLink, mailtoLink, template } from "./about.ts";

test("mail links keep the whole message", () => {
  const link = mailtoLink("a@example.com", "Hi & bye", "one\ntwo?x=1&y=2");
  assert.equal(link, "mailto:a@example.com?subject=Hi%20%26%20bye&body=one%0D%0Atwo%3Fx%3D1%26y%3D2");
  assert.equal(new URL(gmailLink("a@example.com", "S", "b&c")).searchParams.get("body"), "b&c");
  assert.match(template("Sam").body, /^Hi Rahul,[\s\S]*Sam$/);
});
