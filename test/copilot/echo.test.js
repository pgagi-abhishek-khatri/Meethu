const test = require("node:test");
const assert = require("node:assert/strict");
const { echoesCard, echoScore, claimsToCheck } = require("../../src/copilot/core/transcript/echo");

const CARD =
  "Kill switch cancels IBKR orders\n- It cancels only orders tagged with the **simat-** prefix, never the owner's own orders.\n- It blocks new orders and cancels open ones in under **10** seconds.\n- Works even if the web process is stopped, using a local command.";

test("echo: the USER explaining the card in their own words is recognised", () => {
  for (const said of [
    "So the kill switch only cancels the orders that we tagged ourselves, not your own orders.",
    "It cancels open orders in under ten seconds, and it works even when the web process is down.",
    "It cancels open orders in under thirty seconds.",
  ])
    assert.ok(echoesCard(said, [CARD]), said);
});

test("echo: a new topic, a new question and filler are not echoes", () => {
  for (const said of [
    "Now let us talk about the pricing for the annual plans and the invoices.",
    "What about the London shares on the Flagship book?",
    "Okay, so, yeah.",
  ])
    assert.equal(echoesCard(said, [CARD]), null, said);
  assert.equal(echoScore("ok sure", CARD), null, "too few words to tell");
});

test("echo: only numbers the card does not state are claims to check (spoken numbers count)", () => {
  assert.deepEqual(claimsToCheck("It cancels open orders in under ten seconds.", CARD), []);
  assert.deepEqual(claimsToCheck("It cancels open orders in under thirty seconds.", CARD), ["30"]);
  assert.deepEqual(claimsToCheck("It costs 1,500 pounds a month.", CARD), ["1500"]);
  assert.deepEqual(
    claimsToCheck("It only cancels the tagged orders.", CARD),
    [],
    "rephrasing is not a claim"
  );
});
