// Every endpoint, once: its types (Endpoints) and its method, path and access rule
// (ROUTES). The Worker routes with matchRoute, and clients and mocks are typed by
// Endpoints, so the two cannot drift: ROUTES must name every key of Endpoints.
//
// Access: "public" needs nothing; "session" a signed-in browser user; "agent" a
// machine's agent token; "system" the operators only. `scope` says which object the
// role is checked against, and `minRole` the least role there. Finer rules (a member
// sees only their own machines) are the handler's job and are noted in `note`.

import type { Micros } from "./money.ts";
import type { MachineId, MemberId, OrgId, ProjectId, SnapshotId, TeamId } from "./ids.ts";
import type { IsoTime } from "./time.ts";
import type { OrgRole, ProjectRole } from "./objects.ts";
import type { ProviderId } from "./providers.ts";
import type { CredentialAssuranceRequest, ProviderCredential, ProviderPause, PutCredentialRequest } from "./credentials.ts";
import type { OrphanReport } from "./orphans.ts";
import type { StaffAlertsResponse } from "./alerts.ts";
import type { ListSnapshotsResponse, NameSnapshotRequest, RestoreSnapshotRequest, SaveMachineRequest, Snapshot } from "./snapshots.ts";
import type { AgentRestorePointRequest, AgentRestorePointResponse, AgentStorageCredentialsRequest, AgentStorageCredentialsResponse, AgentTeamRestorePointResponse, AgentTeamSaveStatusRequest, AgentTeamStorageCredentialsRequest, AgentTeamStorageCredentialsResponse } from "./storage.ts";
import type { AgentPairingRequest, FleetSetting, SshKeys } from "./host.ts";
import type {
  AgentAbortRequest,
  AgentAnnounceRequest,
  AgentAnnounceResponse,
  AgentEnrollRequest,
  AgentEnrollResponse,
  AgentHeartbeatRequest,
  AgentHeartbeatResponse,
  AgentProvisionRequest,
  AgentProvisionResponse,
  AgentSaveStatusRequest,
  AgentWorkspaceTokenResponse,
  Allocation,
  LedgerEntry,
  Machine,
  MachineSession,
  Me,
  Member,
  Organization,
  PriceListItem,
  Project,
  ProjectLabels,
  ProjectPolicy,
  Quote,
  QuoteRequest,
  SpendCsvGrouping,
  SpendMeter,
  StartMachineRequest,
  StopMachineRequest,
  Team,
} from "./objects.ts";

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** A page of results; pass `next` back as `cursor` for the next page, until it is null. */
export interface Page<T> {
  items: T[];
  next: string | null;
}

export interface Ok {
  ok: true;
}

/** Sign-out: ours has ended; `logoutUrl`, when present, is where the page sends the browser to end the WorkOS session too. */
export interface SignOutResponse extends Ok {
  logoutUrl?: string;
}

/**
 * Whether this browser has a session (unrevoked, unexpired): the page asks this before /v1/me, so a signed-out
 * page load is a 200, not a 401. A yes can still meet a 401 from /v1/me (WorkOS ended the session meanwhile).
 */
export interface SessionState {
  signedIn: boolean;
}

// Request bodies that are not objects of their own.
export interface CreateProjectRequest {
  name: string;
  startsAt: IsoTime;
  endsAt: IsoTime;
  budget: Micros;
  labels?: ProjectLabels | null;
  policy?: Partial<ProjectPolicy>;
}
export interface UpdateProjectRequest {
  name?: string;
  startsAt?: IsoTime;
  endsAt?: IsoTime;
  labels?: ProjectLabels | null;
  policy?: Partial<ProjectPolicy>;
}
export interface InviteMembersRequest {
  members: Array<{ email: string; name?: string; role?: ProjectRole; teamId?: TeamId; allocation?: Micros }>;
}
export interface UpdateMemberRequest {
  name?: string;
  role?: ProjectRole;
  teamId?: TeamId | null;
}
export interface CreateTeamRequest {
  name: string;
  memberIds?: MemberId[];
  allocation?: Micros;
}
export interface UpdateTeamRequest {
  name?: string;
  memberIds?: MemberId[];
}
export interface SetAllocationRequest {
  amount: Micros;
}
/** Move credit between the organization and a project; negative returns it to the org. */
export interface MoveBudgetRequest {
  amount: Micros;
}
export interface AddCreditRequest {
  amount: Micros;
  /** An invoice or purchase-order reference. */
  reference: string;
}

/** A 302 the browser follows: these routes are navigated to, never fetched by a client. */
export type Redirect = never;

/** Path parameters are named `:name` in ROUTES and appear here with the same names. */
export interface Endpoints {
  // auth
  // (sign-in goes through WorkOS AuthKit: the browser navigates to startSignIn, never fetches it; see signin.ts)
  startSignIn: { method: "GET"; path: "/v1/auth/start"; params: {}; query: { return?: string; reauth?: "1" }; body: undefined; response: Redirect };
  signInCallback: { method: "GET"; path: "/v1/auth/callback"; params: {}; query: { code?: string; state?: string; error?: string }; body: undefined; response: Redirect };
  signOut: { method: "POST"; path: "/v1/auth/sign-out"; params: {}; query: {}; body: {}; response: SignOutResponse };
  getSession: { method: "GET"; path: "/v1/auth/session"; params: {}; query: {}; body: undefined; response: SessionState };
  getMe: { method: "GET"; path: "/v1/me"; params: {}; query: { orgId?: OrgId }; body: undefined; response: Me };
  getMyFleet: { method: "GET"; path: "/v1/me/fleet"; params: {}; query: {}; body: undefined; response: FleetSetting };
  putMyFleet: { method: "PUT"; path: "/v1/me/fleet"; params: {}; query: {}; body: FleetSetting; response: FleetSetting };
  getMySshKeys: { method: "GET"; path: "/v1/me/ssh-keys"; params: {}; query: {}; body: undefined; response: SshKeys };
  putMySshKeys: { method: "PUT"; path: "/v1/me/ssh-keys"; params: {}; query: {}; body: SshKeys; response: SshKeys };

  // organizations
  getOrg: { method: "GET"; path: "/v1/orgs/:orgId"; params: { orgId: OrgId }; query: {}; body: undefined; response: Organization };
  addOrgCredit: { method: "POST"; path: "/v1/orgs/:orgId/credit"; params: { orgId: OrgId }; query: {}; body: AddCreditRequest; response: Organization };
  listProjects: { method: "GET"; path: "/v1/orgs/:orgId/projects"; params: { orgId: OrgId }; query: { cursor?: string }; body: undefined; response: Page<Project> };
  createProject: { method: "POST"; path: "/v1/orgs/:orgId/projects"; params: { orgId: OrgId }; query: {}; body: CreateProjectRequest; response: Project };

  // an organization's own provider keys (byok; see credentials.ts)
  listCredentials: { method: "GET"; path: "/v1/orgs/:orgId/credentials"; params: { orgId: OrgId }; query: {}; body: undefined; response: { items: ProviderCredential[] } };
  putCredential: { method: "PUT"; path: "/v1/orgs/:orgId/credentials/:provider"; params: { orgId: OrgId; provider: ProviderId }; query: {}; body: PutCredentialRequest; response: ProviderCredential };
  deleteCredential: { method: "DELETE"; path: "/v1/orgs/:orgId/credentials/:provider"; params: { orgId: OrgId; provider: ProviderId }; query: { id: string; version: string }; body: undefined; response: { removed: true } };
  verifyCredentialAssurance: { method: "POST"; path: "/v1/orgs/:orgId/credentials/assurance"; params: { orgId: OrgId }; query: {}; body: CredentialAssuranceRequest; response: { recentAuthForMs: number } };

  // projects
  getProject: { method: "GET"; path: "/v1/projects/:projectId"; params: { projectId: ProjectId }; query: {}; body: undefined; response: Project };
  updateProject: { method: "PATCH"; path: "/v1/projects/:projectId"; params: { projectId: ProjectId }; query: {}; body: UpdateProjectRequest; response: Project };
  moveProjectBudget: { method: "POST"; path: "/v1/projects/:projectId/budget"; params: { projectId: ProjectId }; query: {}; body: MoveBudgetRequest; response: Project };

  // members and teams
  listMembers: { method: "GET"; path: "/v1/projects/:projectId/members"; params: { projectId: ProjectId }; query: { cursor?: string; teamId?: TeamId }; body: undefined; response: Page<Member> };
  inviteMembers: { method: "POST"; path: "/v1/projects/:projectId/members"; params: { projectId: ProjectId }; query: {}; body: InviteMembersRequest; response: { members: Member[] } };
  updateMember: { method: "PATCH"; path: "/v1/projects/:projectId/members/:memberId"; params: { projectId: ProjectId; memberId: MemberId }; query: {}; body: UpdateMemberRequest; response: Member };
  removeMember: { method: "DELETE"; path: "/v1/projects/:projectId/members/:memberId"; params: { projectId: ProjectId; memberId: MemberId }; query: {}; body: undefined; response: Ok };
  setMemberAllocation: { method: "PUT"; path: "/v1/projects/:projectId/members/:memberId/allocation"; params: { projectId: ProjectId; memberId: MemberId }; query: {}; body: SetAllocationRequest; response: Allocation };
  listTeams: { method: "GET"; path: "/v1/projects/:projectId/teams"; params: { projectId: ProjectId }; query: {}; body: undefined; response: { teams: Team[] } };
  createTeam: { method: "POST"; path: "/v1/projects/:projectId/teams"; params: { projectId: ProjectId }; query: {}; body: CreateTeamRequest; response: Team };
  updateTeam: { method: "PATCH"; path: "/v1/projects/:projectId/teams/:teamId"; params: { projectId: ProjectId; teamId: TeamId }; query: {}; body: UpdateTeamRequest; response: Team };
  deleteTeam: { method: "DELETE"; path: "/v1/projects/:projectId/teams/:teamId"; params: { projectId: ProjectId; teamId: TeamId }; query: {}; body: undefined; response: Ok };
  setTeamAllocation: { method: "PUT"; path: "/v1/projects/:projectId/teams/:teamId/allocation"; params: { projectId: ProjectId; teamId: TeamId }; query: {}; body: SetAllocationRequest; response: Allocation };
  breakTeamLease: { method: "POST"; path: "/v1/projects/:projectId/teams/:teamId/lease/break"; params: { projectId: ProjectId; teamId: TeamId }; query: {}; body: undefined; response: Ok };

  // prices and spend
  listGpuTypes: { method: "GET"; path: "/v1/projects/:projectId/gpu-types"; params: { projectId: ProjectId }; query: {}; body: undefined; response: { items: PriceListItem[]; asOf: IsoTime; paused: ProviderPause[] } };
  quote: { method: "POST"; path: "/v1/projects/:projectId/quote"; params: { projectId: ProjectId }; query: {}; body: QuoteRequest; response: Quote };
  getSpend: { method: "GET"; path: "/v1/projects/:projectId/spend"; params: { projectId: ProjectId }; query: {}; body: undefined; response: { meters: SpendMeter[]; asOf: IsoTime } };
  getSpendCsv: { method: "GET"; path: "/v1/projects/:projectId/spend.csv"; params: { projectId: ProjectId }; query: { by: SpendCsvGrouping }; body: undefined; response: string };
  listLedger: { method: "GET"; path: "/v1/projects/:projectId/ledger"; params: { projectId: ProjectId }; query: { cursor?: string }; body: undefined; response: Page<LedgerEntry> };

  // workspace snapshots (see snapshots.ts)
  listSnapshots: { method: "GET"; path: "/v1/projects/:projectId/snapshots"; params: { projectId: ProjectId }; query: { area: "member" | "team" }; body: undefined; response: ListSnapshotsResponse };
  nameSnapshot: { method: "PUT"; path: "/v1/projects/:projectId/snapshots/:snapshotId/name"; params: { projectId: ProjectId; snapshotId: SnapshotId }; query: {}; body: NameSnapshotRequest; response: Snapshot };
  restoreSnapshot: { method: "POST"; path: "/v1/projects/:projectId/snapshots/:snapshotId/restore"; params: { projectId: ProjectId; snapshotId: SnapshotId }; query: {}; body: RestoreSnapshotRequest; response: Snapshot };

  // machines
  listMachines: { method: "GET"; path: "/v1/projects/:projectId/machines"; params: { projectId: ProjectId }; query: { cursor?: string; all?: "1" }; body: undefined; response: Page<Machine> };
  startMachine: { method: "POST"; path: "/v1/projects/:projectId/machines"; params: { projectId: ProjectId }; query: {}; body: StartMachineRequest; response: Machine };
  stopAllMachines: { method: "POST"; path: "/v1/projects/:projectId/stop-all"; params: { projectId: ProjectId }; query: {}; body: StopMachineRequest; response: { stopping: MachineId[] } };
  getMachine: { method: "GET"; path: "/v1/machines/:machineId"; params: { machineId: MachineId }; query: {}; body: undefined; response: Machine };
  stopMachine: { method: "POST"; path: "/v1/machines/:machineId/stop"; params: { machineId: MachineId }; query: {}; body: StopMachineRequest; response: Machine };
  restartMachine: { method: "POST"; path: "/v1/machines/:machineId/start"; params: { machineId: MachineId }; query: {}; body: {}; response: Machine };
  saveMachine: { method: "POST"; path: "/v1/machines/:machineId/save"; params: { machineId: MachineId }; query: {}; body: SaveMachineRequest; response: Machine };
  deleteMachine: { method: "DELETE"; path: "/v1/machines/:machineId"; params: { machineId: MachineId }; query: {}; body: undefined; response: Ok };
  openMachineSession: { method: "POST"; path: "/v1/machines/:machineId/session"; params: { machineId: MachineId }; query: {}; body: {}; response: MachineSession };
  openJupyterLink: { method: "POST"; path: "/v1/machines/:machineId/jupyter-link"; params: { machineId: MachineId }; query: {}; body: {}; response: { url: string; expiresAt: IsoTime } };

  // agent (on the machine)
  agentAnnounce: { method: "POST"; path: "/v1/agent/announce"; params: {}; query: {}; body: AgentAnnounceRequest; response: AgentAnnounceResponse };
  agentEnroll: { method: "POST"; path: "/v1/agent/enroll"; params: {}; query: {}; body: AgentEnrollRequest; response: AgentEnrollResponse };
  agentHeartbeat: { method: "POST"; path: "/v1/agent/heartbeat"; params: {}; query: {}; body: AgentHeartbeatRequest; response: AgentHeartbeatResponse };
  agentWorkspaceToken: { method: "POST"; path: "/v1/agent/workspace-token"; params: {}; query: {}; body: { incarnation: number }; response: AgentWorkspaceTokenResponse };
  agentSaveStatus: { method: "POST"; path: "/v1/agent/save-status"; params: {}; query: {}; body: AgentSaveStatusRequest; response: Ok };
  agentStorageCredentials: { method: "POST"; path: "/v1/agent/storage-credentials"; params: {}; query: {}; body: AgentStorageCredentialsRequest; response: AgentStorageCredentialsResponse };
  agentRestorePoint: { method: "POST"; path: "/v1/agent/restore-point"; params: {}; query: {}; body: AgentRestorePointRequest; response: AgentRestorePointResponse };
  agentTeamStorageCredentials: { method: "POST"; path: "/v1/agent/team-storage-credentials"; params: {}; query: {}; body: AgentTeamStorageCredentialsRequest; response: AgentTeamStorageCredentialsResponse };
  agentTeamRestorePoint: { method: "POST"; path: "/v1/agent/team-restore-point"; params: {}; query: {}; body: AgentRestorePointRequest; response: AgentTeamRestorePointResponse };
  agentTeamSaveStatus: { method: "POST"; path: "/v1/agent/team-save-status"; params: {}; query: {}; body: AgentTeamSaveStatusRequest; response: Ok };
  agentPairing: { method: "POST"; path: "/v1/agent/pairing"; params: {}; query: {}; body: AgentPairingRequest; response: Ok };
  agentProvision: { method: "POST"; path: "/v1/agent/provision"; params: {}; query: {}; body: AgentProvisionRequest; response: AgentProvisionResponse };
  agentAbort: { method: "POST"; path: "/v1/agent/abort"; params: {}; query: {}; body: AgentAbortRequest; response: {} };

  // operators
  getOrphanReport: { method: "GET"; path: "/v1/system/orphan-report"; params: {}; query: {}; body: undefined; response: OrphanReport };
  listStaffAlerts: { method: "GET"; path: "/v1/staff/alerts"; params: {}; query: { since?: string }; body: undefined; response: StaffAlertsResponse };
}

export type EndpointName = keyof Endpoints;

export type RouteAuth = "public" | "session" | "agent" | "system";

export type RouteAccess =
  | { auth: "public" }
  | { auth: "system" }
  | { auth: "agent" }
  | { auth: "session"; scope: "none" }
  | { auth: "session"; scope: "org"; minRole: OrgRole }
  | { auth: "session"; scope: "project" | "machine"; minRole: ProjectRole };

export type RouteSpec<E extends { method: HttpMethod; path: string }> = {
  method: E["method"];
  path: E["path"];
  access: RouteAccess;
  note?: string;
};

const member = { auth: "session", scope: "project", minRole: "member" } as const;
const assistant = { auth: "session", scope: "project", minRole: "assistant" } as const;
const manager = { auth: "session", scope: "project", minRole: "manager" } as const;
const machineMember = { auth: "session", scope: "machine", minRole: "member" } as const;
const OWN = "a member may act only on their own machines; assistants and above on any in the project";
const SNAPSHOTS_NOTE =
  "only the caller's own member area, or their current team's (area=team; notFound without a team): control derives the area from current membership, and a snapshot outside it is notFound; every refusal is one of SNAPSHOT_REFUSALS";
const CREDENTIALS_NOTE = "byok organizations only (notByok otherwise); every refusal is one of CREDENTIAL_REFUSALS, and nothing ever carries the key";

export const ROUTES: { readonly [K in EndpointName]: RouteSpec<Endpoints[K]> } = {
  startSignIn: {
    method: "GET",
    path: "/v1/auth/start",
    access: { auth: "public" },
    note: "a 302 to WorkOS AuthKit; `return` is kept only if isSafeReturnPath; reauth=1 forces a fresh authentication (for recentAuthForMs), and nothing resumes after it",
  },
  signInCallback: { method: "GET", path: "/v1/auth/callback", access: { auth: "public" }, note: "WorkOS's redirect back: a 302 to the return path with the session cookie, or to /?signin=<SignInOutcome>" },
  signOut: { method: "POST", path: "/v1/auth/sign-out", access: { auth: "session", scope: "none" } },
  getSession: { method: "GET", path: "/v1/auth/session", access: { auth: "public" }, note: "200 { signedIn } either way: the signed-out page load's check, never a 401" },
  getMe: {
    method: "GET",
    path: "/v1/me",
    access: { auth: "session", scope: "none" },
    note: "orgId (optional, isId org; badRequest otherwise) chooses the organization recentAuthForMs is for; without it, or for an organization the caller doesn't own, recentAuthForMs is null",
  },
  getMyFleet: { method: "GET", path: "/v1/me/fleet", access: { auth: "session", scope: "none" }, note: "host.ts: the caller's own fleet, or null" },
  putMyFleet: { method: "PUT", path: "/v1/me/fleet", access: { auth: "session", scope: "none" }, note: "host.ts: set or clear (null) the caller's own fleet, which their pods pair with; pods already enrolled keep the fleet they were given" },
  getMySshKeys: { method: "GET", path: "/v1/me/ssh-keys", access: { auth: "session", scope: "none" }, note: "host.ts: the caller's own SSH public keys" },
  putMySshKeys: { method: "PUT", path: "/v1/me/ssh-keys", access: { auth: "session", scope: "none" }, note: "host.ts: replace the caller's own SSH public keys (at most 16); machines get them at their next enroll" },

  getOrg: { method: "GET", path: "/v1/orgs/:orgId", access: { auth: "session", scope: "org", minRole: "viewer" } },
  addOrgCredit: { method: "POST", path: "/v1/orgs/:orgId/credit", access: { auth: "system" }, note: "manual top-up against an invoice or PO" },
  listProjects: { method: "GET", path: "/v1/orgs/:orgId/projects", access: { auth: "session", scope: "org", minRole: "viewer" } },
  createProject: { method: "POST", path: "/v1/orgs/:orgId/projects", access: { auth: "session", scope: "org", minRole: "owner" } },

  listCredentials: { method: "GET", path: "/v1/orgs/:orgId/credentials", access: { auth: "session", scope: "org", minRole: "owner" }, note: CREDENTIALS_NOTE },
  putCredential: {
    method: "PUT",
    path: "/v1/orgs/:orgId/credentials/:provider",
    access: { auth: "session", scope: "org", minRole: "owner" },
    note: `${CREDENTIALS_NOTE}; consumes one live assurance (verifyCredentialAssurance; reauthenticate otherwise); the key is checked with isCredentialKeyShape before anything else, then with the provider, and only then stored; expected must name the current key (badExpected if malformed, busy if stale)`,
  },
  deleteCredential: {
    method: "DELETE",
    path: "/v1/orgs/:orgId/credentials/:provider",
    access: { auth: "session", scope: "org", minRole: "owner" },
    note: `${CREDENTIALS_NOTE}; consumes one live assurance (reauthenticate otherwise); the query's id and version must name the current key (badExpected if malformed, busy if stale, noKey if none); takes effect at once`,
  },
  verifyCredentialAssurance: {
    method: "POST",
    path: "/v1/orgs/:orgId/credentials/assurance",
    access: { auth: "session", scope: "org", minRole: "owner" },
    note: `${CREDENTIALS_NOTE}; body at most 256 bytes, checked before parsing; needs a fresh sign-in (reauthenticate), then reserves one unit of the organization's hourly check quota (tooManyChecks), then verifies the code against the owner's one authenticator factor (mfaRequired without one, mfaInvalid if wrong); success opens a single-use, session-bound assurance for one key change`,
  },

  getProject: { method: "GET", path: "/v1/projects/:projectId", access: member },
  updateProject: { method: "PATCH", path: "/v1/projects/:projectId", access: manager },
  moveProjectBudget: { method: "POST", path: "/v1/projects/:projectId/budget", access: { auth: "session", scope: "project", minRole: "owner" }, note: "the project owner must also be an org owner" },

  listMembers: { method: "GET", path: "/v1/projects/:projectId/members", access: assistant },
  inviteMembers: { method: "POST", path: "/v1/projects/:projectId/members", access: manager, note: "authz.canInvite for each row" },
  updateMember: { method: "PATCH", path: "/v1/projects/:projectId/members/:memberId", access: manager, note: "authz.canUpdateMember" },
  removeMember: { method: "DELETE", path: "/v1/projects/:projectId/members/:memberId", access: manager, note: "authz.canRemoveMember" },
  setMemberAllocation: { method: "PUT", path: "/v1/projects/:projectId/members/:memberId/allocation", access: manager },
  listTeams: { method: "GET", path: "/v1/projects/:projectId/teams", access: member, note: "members see their own team only" },
  createTeam: { method: "POST", path: "/v1/projects/:projectId/teams", access: manager },
  updateTeam: { method: "PATCH", path: "/v1/projects/:projectId/teams/:teamId", access: manager },
  deleteTeam: { method: "DELETE", path: "/v1/projects/:projectId/teams/:teamId", access: manager },
  setTeamAllocation: { method: "PUT", path: "/v1/projects/:projectId/teams/:teamId/allocation", access: manager },
  breakTeamLease: { method: "POST", path: "/v1/projects/:projectId/teams/:teamId/lease/break", access: manager, note: "team-save.ts: the team folder's writer lease ended by a manager (an audit row names who); the holder's machine keeps running but gets no team-save credential, and its stop copies its unsaved team edits into its home" },

  listGpuTypes: { method: "GET", path: "/v1/projects/:projectId/gpu-types", access: member, note: "paused[].detail only for manager and above, by role" },
  quote: { method: "POST", path: "/v1/projects/:projectId/quote", access: member },
  getSpend: { method: "GET", path: "/v1/projects/:projectId/spend", access: member, note: "members see their own and their team's meters only" },
  getSpendCsv: { method: "GET", path: "/v1/projects/:projectId/spend.csv", access: assistant },
  listLedger: { method: "GET", path: "/v1/projects/:projectId/ledger", access: manager },

  listSnapshots: { method: "GET", path: "/v1/projects/:projectId/snapshots", access: member, note: `${SNAPSHOTS_NOTE}; current is the gateway's HEAD at listing time` },
  nameSnapshot: {
    method: "PUT",
    path: "/v1/projects/:projectId/snapshots/:snapshotId/name",
    access: member,
    note: `${SNAPSHOTS_NOTE}; a name used in the area is nameTaken, more than snapshotNamedMax named is tooManyNamed; null unnames`,
  },
  restoreSnapshot: {
    method: "POST",
    path: "/v1/projects/:projectId/snapshots/:snapshotId/restore",
    access: member,
    note: `${SNAPSHOTS_NOTE}; no recent reauth (SEC); claims the area (restoreInProgress if claimed, writerRunning while a machine's pinned area keys name it), then the gateway writes a new restore snapshot from the target; answers only once the claim is done or failed`,
  },

  listMachines: { method: "GET", path: "/v1/projects/:projectId/machines", access: member, note: "all=1 needs assistant; otherwise the caller's own" },
  startMachine: { method: "POST", path: "/v1/projects/:projectId/machines", access: member, note: "startDuringRestore while a restore claims the caller's member area or current team's area" },
  stopAllMachines: { method: "POST", path: "/v1/projects/:projectId/stop-all", access: assistant, note: "save=false needs manager" },
  getMachine: { method: "GET", path: "/v1/machines/:machineId", access: machineMember, note: OWN },
  stopMachine: { method: "POST", path: "/v1/machines/:machineId/stop", access: machineMember, note: `${OWN}; save=false needs manager; conflict (try again) when its files finish restoring while the stop is being written` },
  restartMachine: { method: "POST", path: "/v1/machines/:machineId/start", access: machineMember, note: `${OWN}; startDuringRestore while a restore claims one of the areas it would pin` },
  saveMachine: { method: "POST", path: "/v1/machines/:machineId/save", access: machineMember, note: `${OWN}; an optional name (isSnapshotName) names the snapshot this save produces, and a failed save names nothing` },
  deleteMachine: { method: "DELETE", path: "/v1/machines/:machineId", access: machineMember, note: OWN },
  openMachineSession: { method: "POST", path: "/v1/machines/:machineId/session", access: machineMember, note: "the machine's own member only" },
  openJupyterLink: { method: "POST", path: "/v1/machines/:machineId/jupyter-link", access: machineMember, note: "the machine's own member only" },

  agentAnnounce: {
    method: "POST",
    path: "/v1/agent/announce",
    access: { auth: "public" },
    note: "VM mode: authenticated by the launch nonce, the edge's client IPv4 and the boot script's hash; one attempt (a second terminates); every refusal is one fixed 403",
  },
  agentEnroll: { method: "POST", path: "/v1/agent/enroll", access: { auth: "public" }, note: "authenticated by the boot token in the body (bootExchange); a second use is refused (tokenReused), alerted and terminates the machine; container mode: 503 notReady with Retry-After when every check passed but the provider doesn't show the pod running yet or can't be read for now (retry); any other refusal, and every VM-mode refusal, 403 (final)" },
  agentHeartbeat: { method: "POST", path: "/v1/agent/heartbeat", access: { auth: "agent" } },
  agentWorkspaceToken: { method: "POST", path: "/v1/agent/workspace-token", access: { auth: "agent" } },
  agentSaveStatus: { method: "POST", path: "/v1/agent/save-status", access: { auth: "agent" } },
  agentRestorePoint: { method: "POST", path: "/v1/agent/restore-point", access: { auth: "agent" }, note: "storage.ts: the snapshot a start's restore must restore: the machine's latest save control recorded done, or null; never the repository's newest (SEC's P2)" },
  agentStorageCredentials: { method: "POST", path: "/v1/agent/storage-credentials", access: { auth: "agent" }, note: "storage.ts: one purpose per credential, minted only in that purpose's machine states; a restore reads and lists; a save or final save also puts, never deletes (forget, the only purpose that deletes, is never minted yet), within the backup engine's layout under the machine's own prefix" },
  agentTeamStorageCredentials: { method: "POST", path: "/v1/agent/team-storage-credentials", access: { auth: "agent" }, note: "storage.ts: the team folder's credentials on teams/<project>/<team>/: team-restore reads and lists for a machine of a live team with a repository; team-save also puts (never deletes), only for the lease holder's machine, only while the deploy's lock check on teams/ has passed" },
  agentTeamRestorePoint: { method: "POST", path: "/v1/agent/team-restore-point", access: { auth: "agent" }, note: "storage.ts: the team's latest snapshot control recorded from a lease holder's good save (never a listing's newest), or null, and the repository's key id; 409 while the team has no repository" },
  agentTeamSaveStatus: { method: "POST", path: "/v1/agent/team-save-status", access: { auth: "agent" }, note: "storage.ts: the lease holder's good team save, recorded only while the lease names that machine and incarnation; 409 otherwise" },
  agentPairing: { method: "POST", path: "/v1/agent/pairing", access: { auth: "agent" }, note: "host.ts: the host's pairing code (at most ten minutes, sec2's G4) until the agent reports the pod paired; that incarnation only, while starting, running or saving" },
  agentProvision: { method: "POST", path: "/v1/agent/provision", access: { auth: "agent" }, note: "the member's single-use provisioned token, and the agent's reports on it (AgentProvisionRequest)" },
  agentAbort: { method: "POST", path: "/v1/agent/abort", access: { auth: "public" }, note: "authenticated by the boot token in the body; uses it up and terminates the machine" },

  listStaffAlerts: {
    method: "GET",
    path: "/v1/staff/alerts",
    access: { auth: "public" },
    note: "control's alerts, ids only (staff-alerts.ts): to a staff session, its projects' machines' alerts; to the alerts-reader token (Authorization: Bearer, checked by its sha256 against ALERTS_READER_SHA256), every alert, at most 30 reads a minute; anything else is unauthenticated",
  },
  getOrphanReport: {
    method: "GET",
    path: "/v1/system/orphan-report",
    access: { auth: "system" },
    note: "declared for later: operators read the sweep's stored report with a read-only script for now; this route only ever reads it, never sweeps or terminates",
  },
};

export interface RouteMatch {
  name: EndpointName;
  params: Record<string, string>;
}

/** Path segments may hold only these characters; anything else never matches. */
const SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * The endpoint for a method and a path (without query string), and its path
 * parameters; null when none matches. Literal segments must match exactly.
 */
export function matchRoute(method: string, path: string): RouteMatch | null {
  const parts = path.split("/");
  for (const name of Object.keys(ROUTES) as EndpointName[]) {
    const spec = ROUTES[name];
    if (spec.method !== method) continue;
    const pattern = spec.path.split("/");
    if (pattern.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < pattern.length; i++) {
      const p = pattern[i] as string;
      const s = parts[i] as string;
      if (p.startsWith(":")) {
        if (!SEGMENT.test(s)) {
          ok = false;
          break;
        }
        params[p.slice(1)] = s;
      } else if (p !== s) {
        ok = false;
        break;
      }
    }
    if (ok) return { name, params };
  }
  return null;
}

/** Fill a route's path parameters, for clients. Each value must be a valid segment. */
export function buildPath(name: EndpointName, params: Record<string, string>): string {
  return ROUTES[name].path
    .split("/")
    .map((p) => {
      if (!p.startsWith(":")) return p;
      const v = params[p.slice(1)];
      if (v === undefined || !SEGMENT.test(v)) throw new RangeError(`bad or missing path parameter ${p} for ${name}`);
      return v;
    })
    .join("/");
}
