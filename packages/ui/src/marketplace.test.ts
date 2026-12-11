import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentNeedsConsentText,
  folderWords,
  MARKETPLACE_POLICY_HELP,
  marketplaceKeyNotice,
  marketplaceNotice,
  needsMarketplaceConsent,
  runsOnView,
  STANDING_CONSENT_STALE,
  standingConsentConfirm,
  standingConsentLine,
} from "./marketplace.ts";

test("folderWords names the home, a team by name, and a nameless team plainly", () => {
  assert.equal(folderWords({ kind: "home" }), "your home folder");
  assert.equal(folderWords({ kind: "team", name: "Physics 101" }), "the team folder “Physics 101”");
  assert.equal(folderWords({ kind: "team", name: "  Lab  " }), "the team folder “Lab”");
  assert.equal(folderWords({ kind: "team", name: "   " }), "a team folder");
});

test("the notice names the provider and the folder in the body and in the confirmation", () => {
  const n = marketplaceNotice("Vast.ai", { kind: "team", name: "Lab" });
  assert.equal(n.title, "This machine runs on a marketplace host");
  assert.equal(n.paragraphs.length, 3);
  assert.ok(n.paragraphs[0]!.startsWith("Vast.ai rents it from an independent operator"));
  assert.ok(n.paragraphs[0]!.includes("the files in the team folder “Lab”"));
  assert.ok(n.paragraphs[0]!.includes("passwords or API keys"));
  assert.ok(n.paragraphs[1]!.includes("After the machine is deleted"));
  assert.ok(n.paragraphs[2]!.includes("pick a datacenter offer"));
  assert.equal(n.confirm, "I understand that the host's operator can read this machine's memory and files, including the team folder “Lab”, while it runs.");
  const home = marketplaceNotice("Lium", { kind: "home" });
  assert.ok(home.paragraphs[0]!.startsWith("Lium rents it"));
  assert.ok(home.confirm.includes("including your home folder,"));
});

test("a missing provider name still reads as a sentence", () => {
  assert.ok(marketplaceNotice("  ", { kind: "home" }).paragraphs[0]!.startsWith("This provider rents it"));
  assert.ok(marketplaceKeyNotice("").startsWith("This provider is a marketplace"));
  assert.equal(runsOnView({ providerName: "", trust: "marketplace" }, { kind: "home" })?.label, "Runs on This provider, operated by a third party");
});

test("the key-owner short form and the policy help say what members are asked and who can read what", () => {
  const k = marketplaceKeyNotice("Vast.ai");
  assert.ok(k.startsWith("Vast.ai is a marketplace"));
  assert.ok(k.includes("including the home or team folder used"));
  assert.ok(k.includes("confirm it before each launch"));
  assert.ok(k.includes("Team owners can turn marketplace hosts off"));
  assert.ok(MARKETPLACE_POLICY_HELP.includes("can read this team's folder"));
});

test("runsOnView: the line only for a marketplace host, with the folder in its help", () => {
  assert.equal(runsOnView(null, { kind: "home" }), null);
  assert.equal(runsOnView(undefined, { kind: "home" }), null);
  assert.equal(runsOnView({ providerName: "RunPod", trust: "trusted" }, { kind: "home" }), null);
  assert.deepEqual(runsOnView({ providerName: "Vast.ai", trust: "marketplace" }, { kind: "team", name: "Lab" }), {
    label: "Runs on Vast.ai, operated by a third party",
    help: "The operator of this computer can read its memory and files, including the team folder “Lab”, while it runs. You confirmed this at start.",
  });
});

test("needsMarketplaceConsent: only a marketplace offer", () => {
  assert.equal(needsMarketplaceConsent({ trust: "marketplace" }), true);
  assert.equal(needsMarketplaceConsent({ trust: "trusted" }), false);
  assert.equal(needsMarketplaceConsent(null), false);
  assert.equal(needsMarketplaceConsent(undefined), false);
});

test("standing consent words: the folder named twice in the confirmation, revocable, and the Settings line", () => {
  const c = standingConsentConfirm({ kind: "team", name: "Lab" });
  assert.ok(c.startsWith("Let my agents start machines on marketplace hosts for the team folder “Lab”."));
  assert.ok(c.includes("including the team folder “Lab”, while it runs"));
  assert.ok(c.includes("turn this off at any time in Settings"));
  assert.equal(standingConsentLine({ kind: "home" }, "3 days ago"), "Agents may start marketplace machines for your home folder (given 3 days ago).");
  assert.ok(STANDING_CONSENT_STALE.includes("notice changed"));
});

test("an agent's refused start tells the person what to do, naming the provider and folder", () => {
  const t = agentNeedsConsentText("Vast.ai", { kind: "home" });
  assert.ok(t.startsWith("An agent asked to start a machine on Vast.ai, a marketplace host, for your home folder."));
  assert.ok(t.includes("needs your confirmation first"));
  assert.ok(agentNeedsConsentText(" ", { kind: "team", name: "" }).includes("on This provider, a marketplace host, for a team folder."));
});
