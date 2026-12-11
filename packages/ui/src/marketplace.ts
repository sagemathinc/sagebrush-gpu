/**
 * Marketplace hosts (Vast, Lium): the disclosure shown before each launch, its short form for the key owner, the
 * team-policy help text, and the "Runs on <provider>, operated by a third party" line shown while the machine exists.
 * The words follow plans/gpu-byok-g4-notice.md (draft 2, William's override of Dec 10: disclosure is the control).
 * Control decides which hosts are marketplace hosts (its registry), never this file: these functions only word it.
 */

/** Who operates the host, as control's registry says (gpu-marketplace-disclosure-api.md §1). */
export type HostTrust = "trusted" | "marketplace";

/** The folder the launch mounts, as the notice names it: the member's home, or a team folder by its display name. */
export type NoticeFolder = { kind: "home" } | { kind: "team"; name: string };

/** The folder in the notice's words. A team name is quoted as given; an empty one still says "a team folder". */
export function folderWords(folder: NoticeFolder): string {
  if (folder.kind === "home") return "your home folder";
  const name = folder.name.trim();
  return name === "" ? "a team folder" : `the team folder “${name}”`;
}

/** A provider's display name, or a plain fallback when control sent none. */
function providerWords(providerName: string): string {
  const p = providerName.trim();
  return p === "" ? "This provider" : p;
}

export interface MarketplaceNotice {
  title: string;
  paragraphs: string[];
  /** The checkbox label; Start stays disabled until it's ticked. */
  confirm: string;
}

/** The notice before Start, for an offer whose trust is "marketplace". */
export function marketplaceNotice(providerName: string, folder: NoticeFolder): MarketplaceNotice {
  const where = folderWords(folder);
  return {
    title: "This machine runs on a marketplace host",
    paragraphs: [
      `${providerWords(providerName)} rents it from an independent operator, not a datacenter we've vetted. While the machine runs, that operator can read its memory and its files. That includes the files in ${where}, and anything you type or paste, such as passwords or API keys.`,
      "After the machine is deleted, its access to your stored files ends: what's left on the host can't fetch more of your data.",
      "If these files must not be seen by a third party, pick a datacenter offer instead.",
    ],
    confirm: `I understand that the host's operator can read this machine's memory and files, including ${where}, while it runs.`,
  };
}

/** The short form shown to the org owner when they save a marketplace provider's key. */
export function marketplaceKeyNotice(providerName: string): string {
  return `${providerWords(providerName)} is a marketplace: each machine runs on an independent operator's computer, and that operator can read the machine's memory and files while it runs, including the home or team folder used. Members see this and confirm it before each launch. Team owners can turn marketplace hosts off for their team.`;
}

/** The help text beside the owner's "Allow marketplace hosts" policy toggle. */
export const MARKETPLACE_POLICY_HELP =
  "Allow marketplace hosts (cheaper, more GPUs). Their operators can read this team's folder on any machine that runs there.";

/**
 * The line shown on the machine card while a marketplace machine exists (from launch until it's deleted), with its
 * help text; null for a trusted host, or when control sent no host.
 */
export function runsOnView(host: { providerName: string; trust: HostTrust } | null | undefined, folder: NoticeFolder): { label: string; help: string } | null {
  if (host == null || host.trust !== "marketplace") return null;
  return {
    label: `Runs on ${providerWords(host.providerName)}, operated by a third party`,
    help: `The operator of this computer can read its memory and files, including ${folderWords(folder)}, while it runs. You confirmed this at start.`,
  };
}

/** Whether Start needs the notice: only for a marketplace offer. */
export function needsMarketplaceConsent(offer: { trust: HostTrust } | null | undefined): boolean {
  return offer != null && offer.trust === "marketplace";
}

/**
 * Standing consent (coordinator ruling on sec2 #1, Dec 11): given only in the person's own signed-in UI session, scoped
 * to one folder, shown in settings, revocable, and void when the notice's words change. It lets the person's agents
 * start marketplace machines for that folder without asking each time.
 */
export function standingConsentConfirm(folder: NoticeFolder): string {
  return `Let my agents start machines on marketplace hosts for ${folderWords(folder)}. I understand that each host's operator can read the machine's memory and files, including ${folderWords(folder)}, while it runs. I can turn this off at any time in Settings.`;
}

/** One standing consent's line in Settings. */
export function standingConsentLine(folder: NoticeFolder, givenAgo: string): string {
  return `Agents may start marketplace machines for ${folderWords(folder)} (given ${givenAgo}).`;
}

/** Why a standing consent stopped working after the notice changed: shown once in Settings, with a way to give it again. */
export const STANDING_CONSENT_STALE =
  "The marketplace notice changed, so your earlier permission for agents no longer applies. Read the new notice and give it again if you still want agents to start marketplace machines.";

/** Shown to the person when an agent's start was refused for want of consent (control's marketplaceConsentRequired). */
export function agentNeedsConsentText(providerName: string, folder: NoticeFolder): string {
  return `An agent asked to start a machine on ${providerWords(providerName)}, a marketplace host, for ${folderWords(folder)}. It needs your confirmation first: open the machine list to read the notice and start it yourself, or let agents start marketplace machines for this folder in Settings.`;
}
