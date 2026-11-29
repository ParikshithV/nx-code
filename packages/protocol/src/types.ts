// ---------- Graph ----------

/**
 * Node kinds are framework-agnostic. Code structure comes from the parser
 * (dir/file/class/function/method); "boundary" kinds (route/table/env/external)
 * come from universal heuristics over string literals and env access.
 */
export type NodeKind =
  | 'dir'
  | 'file'
  | 'class'
  | 'function'
  | 'method'
  | 'route' // an URL path that some code serves and/or requests
  | 'table' // a datastore table referenced from SQL strings
  | 'env' // an environment variable
  | 'external'; // an external host the code talks to

export type EdgeKind =
  | 'contains' // dir→file, file→symbol, class→method
  | 'imports' // file→file
  | 'calls' // symbol→symbol
  | 'http' // symbol→route (the code requests this path)
  | 'serves' // route→symbol (the code registers a handler for this path)
  | 'queries' // symbol→table
  | 'reads_env' // symbol→env
  | 'external' // symbol→external host
  | 'annotated'; // added by an agent or a person

export const BOUNDARY_KINDS: NodeKind[] = ['route', 'table', 'env', 'external'];
export const SYMBOL_KINDS: NodeKind[] = ['class', 'function', 'method'];

export interface GraphNode {
  id: string;
  kind: NodeKind;
  name: string;
  /** project-relative path for code nodes */
  file?: string;
  startLine?: number;
  endLine?: number;
  lang?: string;
  /** e.g. "(text: string, voice?: string): Promise<Buffer>" */
  signature?: string;
  /** id of the containing node (dir/file/class) */
  parent?: string;
  /** true when the node lives in a test file */
  test?: boolean;
  meta?: Record<string, unknown>;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  /** data passed along the edge: call arguments, request body, SQL verb... */
  label?: string;
  /** 0..1; name-based resolution with several candidates is < 1 */
  confidence?: number;
  file?: string;
  line?: number;
  /** annotated edges: added by a person, or by an AI agent (hidden while AI is off) */
  source?: AnnotationSource;
  /** an ambiguous call whose target Jev picked; `confidence` is then Jev's probability (hidden while AI is off) */
  judged?: boolean;
}

export type AnnotationSource = 'user' | 'agent';

export interface GraphStats {
  files: number;
  nodes: number;
  edges: number;
  languages: Record<string, number>;
  durationMs: number;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  indexedAt: number;
  stats: GraphStats;
}

export interface NodeRef {
  id: string;
  kind: NodeKind;
  name: string;
  file?: string;
  line?: number;
  edgeKind?: EdgeKind;
  label?: string;
  /** < 1: the static analysis guessed this link between several candidates */
  confidence?: number;
  /** Jev picked this target for an ambiguous call */
  judged?: boolean;
  /** for guessed / judged links: the file the candidate is defined in (`file` is where the call is) */
  defFile?: string;
}

export interface Commit {
  hash: string;
  author: string;
  date: string;
  subject: string;
}

export interface Summary {
  /** an Explanation as JSON (see parseExplanation); older caches hold plain text */
  text: string;
  /** the code changed since this was written */
  stale?: boolean;
  provider: string;
  hash: string;
  createdAt: number;
  /** Jev checked the claims (effects / watch items) against the source */
  check?: ExplanationCheck;
}

/** Fast judgments about an explanation: which claims the source does not support. */
export interface ExplanationCheck {
  model: string;
  /** effects / watch items, as written, that Jev found unsupported (p(supported) < 0.5) */
  unsupported: string[];
  /** the code changed but Jev judged the explanation still holds, so it was kept */
  revalidatedAt?: number;
}

export interface RuntimeNodeStats {
  count: number;
  errors: number;
  avgMs: number;
  p95Ms: number;
  lastSeen: number;
  samples: Record<string, unknown>[];
}

export interface RuntimeEdgeStats {
  from: string;
  to: string;
  count: number;
}

export interface NodeDetail {
  node: GraphNode;
  source?: string;
  callers: NodeRef[];
  callees: NodeRef[];
  /** test symbols that reach this node */
  tests: NodeRef[];
  children: NodeRef[];
  history: Commit[];
  summary?: Summary;
  runtime?: RuntimeNodeStats;
  /** what this node is for, judged by Jev (while AI is on) */
  role?: NodeRole;
  /** links Jev thinks exist at runtime, touching this node (while AI is on) */
  suggestions?: LinkSuggestion[];
}

/** What a piece of code is for. Judged per file, class and function. */
export const ROLES = {
  entry: { label: 'entry point', hint: 'where outside requests or commands come in: route handlers, CLI commands, main, event handlers' },
  logic: { label: 'core logic', hint: 'business or domain rules: decides what should happen' },
  data: { label: 'data access', hint: 'reads or writes a database, files, a cache or other storage' },
  integration: { label: 'integration', hint: 'talks to an external service, API or process' },
  ui: { label: 'UI', hint: 'renders or handles a user interface (web, terminal)' },
  wiring: { label: 'wiring', hint: 'sets up and connects other parts: startup, routing tables, dependency setup, orchestration' },
  util: { label: 'helper', hint: 'a small reusable helper with no domain knowledge' },
  config: { label: 'config', hint: 'configuration, settings or constants' },
  types: { label: 'types', hint: 'type definitions, schemas or data models with little behaviour' },
} as const;
export type RoleId = keyof typeof ROLES;

export interface NodeRole {
  id: RoleId;
  /** Jev's probability for this role */
  p: number;
}

/** A runtime link the static analysis can't see (a shared event, queue or method name), suggested by Jev. */
export interface LinkSuggestion {
  key: string;
  from: string;
  to: string;
  fromName: string;
  toName: string;
  /** the shared string */
  value: string;
  p: number;
}

export interface FlowStep {
  depth: number;
  node: NodeRef;
  via?: { kind: EdgeKind; label?: string };
}

export interface Flow {
  entry: NodeRef;
  steps: FlowStep[];
  nodeIds: string[];
  edgeIds: string[];
}

// ---------- Projects ----------

export type ProjectMode = 'ide' | 'container';

export interface ContainerConfig {
  /** base image, used when no dockerfile is given */
  image?: string;
  /** project-relative Dockerfile; built as flocode/<project id> */
  dockerfile?: string;
  /** run once after the container is created, e.g. "npm ci" */
  setup?: string;
  /** starts the end product, e.g. "npm start" */
  run?: string;
  /** container ports to publish */
  ports?: number[];
  env?: Record<string, string>;
}

export interface ProjectSettings {
  mode: ProjectMode;
  container: ContainerConfig;
  /** glob-ish path prefixes to skip while indexing */
  ignore: string[];
  /** agent to use for this project; falls back to the user's default AI provider */
  defaultProvider?: ProviderId;
  /** fast judgments (Jev) for this project; on unless set to false */
  judge?: boolean;
}

export interface ProjectInfo {
  id: string;
  name: string;
  root: string;
  settings: ProjectSettings;
  indexedAt?: number;
  stats?: GraphStats;
  indexing?: boolean;
  /** Jev call resolution for this project, while Jev is on for it */
  judge?: JudgeProgress;
}

export interface JudgeProgress {
  /** ambiguous call sites in the graph */
  ambiguous: number;
  /** of those, how many Jev has answered */
  judged: number;
  /** nodes with a role / nodes that get one */
  roles: { done: number; total: number };
  /** suggested runtime links waiting for a person to accept or dismiss */
  suggestions: number;
  running: boolean;
  /** what the background pass is doing */
  phase?: 'calls' | 'roles' | 'links';
  error?: string;
}

// ---------- Agents ----------

/**
 * claude: Claude Agent SDK → local `claude` CLI · codex: Codex SDK → local `codex` CLI (ChatGPT sign-in)
 * `ep:<id>`: an OpenAI-compatible chat completions endpoint the user typed in (OpenRouter, OpenAI, Ollama, LM Studio…)
 */
export type ProviderId = 'claude' | 'codex' | `ep:${string}`;

export const CLI_LABEL = { claude: 'Claude', codex: 'ChatGPT (Codex)' } as const;

export const isEndpointId = (id: string): id is `ep:${string}` => id.startsWith('ep:');

/** A provider's display name: the CLI's name, or the name the user gave the endpoint. */
export function providerLabel(id: string | undefined, ai?: Pick<AiState, 'endpoints'> | null): string {
  if (!id) return '—';
  if (id === 'claude' || id === 'codex') return CLI_LABEL[id];
  if (id === 'openai') return 'OpenAI-compatible API'; // sessions from before named endpoints
  const ep = ai?.endpoints?.find((e) => e.id === id);
  return ep?.name ?? id.replace(/^ep:/, '');
}

export interface ProviderInfo {
  id: ProviderId;
  available: boolean;
  cliPath?: string;
  reason?: string;
}

/** An OpenAI-compatible endpoint as the clients see it: the key itself never leaves the daemon. */
export interface EndpointInfo {
  /** `ep:<slug>` */
  id: ProviderId;
  name: string;
  baseUrl: string;
  model: string;
  /** read the key from this environment variable of the daemon */
  apiKeyEnv?: string;
  /** a key is stored in ~/.flocode/secrets.json */
  hasKey: boolean;
  /** OpenRouter only: also route to model hosts that may keep or train on prompts (off by default) */
  allowDataCollection?: boolean;
}

export interface EndpointInput {
  /** keep the id to edit an endpoint; omit to add one */
  id?: ProviderId;
  name: string;
  baseUrl: string;
  model: string;
  /** stored with mode 0600; omit to keep the stored one, "" to remove it */
  apiKey?: string;
  apiKeyEnv?: string;
  allowDataCollection?: boolean;
}

/** Jev (Typesafe System One): fast typed judgments. Not a chat model; never writes text or code. */
export interface JudgeState {
  /** a Jev key is stored */
  configured: boolean;
  /** configured, AI switched on and not locked off */
  active: boolean;
  /** pinned model, e.g. jev-1.14.0 */
  model: string;
}

/**
 * The AI switch. flocode works fully without AI: the graph, flows, inspector,
 * editor, edits, containers and runtime overlay are deterministic. AI features
 * (agent chat, explanations, Jev judgments, the MCP endpoint for agents) exist only while `active`.
 */
export interface AiState {
  /** AI is on: configured, switched on, not locked off, and an agent provider or Jev is set up */
  active: boolean;
  /** active and at least one agent provider is set up (chat, explanations) */
  agents: boolean;
  /** onboarding finished (including "no AI") */
  configured: boolean;
  /** the user's on/off switch */
  enabled: boolean;
  /** forced off for this daemon by `--no-ai` / FLOCODE_AI=off; the switch cannot override it */
  locked?: 'flag' | 'env';
  /** providers the user set up, with live availability */
  providers: ProviderInfo[];
  defaultProvider?: ProviderId;
  /** provider for "Explain"; falls back to the default */
  explainProvider?: ProviderId;
  /** model per CLI provider, e.g. { claude: 'haiku' }; empty = the CLI's default */
  models: Partial<Record<'claude' | 'codex', string>>;
  endpoints: EndpointInfo[];
  judge: JudgeState;
}

/**
 * The graph MCP endpoint for your own tools (Claude Code, Codex, any MCP client).
 * Separate from the AI switch: it serves plain graph data and runs no model.
 * flocode's built-in agents use it too, but under their own token, governed by the AI switch.
 */
export interface McpState {
  enabled: boolean;
  /** closed by --no-ai / FLOCODE_AI=off */
  locked: boolean;
}

export interface AiConfigureInput {
  /** agent providers to use; [] with no Jev key means "no AI" */
  providers: ProviderId[];
  defaultProvider?: ProviderId;
  explainProvider?: ProviderId;
  /** model per CLI provider (claude / codex); an endpoint's model is in `endpoints` */
  models?: Partial<Record<'claude' | 'codex', string>>;
  /** the full list of endpoints: ones left out are removed with their keys. Omit to keep them. */
  endpoints?: EndpointInput[];
  /** Jev key: omit to keep, "" to remove */
  jevKey?: string;
  /** defaults to true when something is set up */
  enabled?: boolean;
}

export type AgentEvent =
  | { type: 'user'; text: string }
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; output: string; isError?: boolean }
  | { type: 'highlight'; nodeIds: string[]; note?: string }
  | { type: 'edit_proposed'; editId: string; path: string }
  | { type: 'status'; status: AgentStatus; message?: string }
  | { type: 'done'; costUsd?: number; error?: string };

export type AgentStatus = 'idle' | 'running' | 'error';

export interface AgentSessionInfo {
  id: string;
  projectId: string;
  provider: ProviderId;
  title: string;
  status: AgentStatus;
  createdAt: number;
  events: AgentEvent[];
}

// ---------- Edits ----------

export type EditStatus = 'pending' | 'applied' | 'rejected' | 'conflict';

export interface EditProposal {
  id: string;
  projectId: string;
  sessionId?: string;
  path: string;
  /** "replace": swap oldString for newString once; "create": write a new file */
  kind: 'replace' | 'create';
  oldString?: string;
  newString: string;
  reason: string;
  status: EditStatus;
  /** unified diff, for review */
  diff: string;
  createdAt: number;
  error?: string;
  /** Jev's review of the diff (hidden while AI is off) */
  review?: EditReview;
}

/** An ambiguous call site and what Jev made of it. */
export interface JudgedCall {
  key: string;
  from: string;
  file: string;
  line: number;
  name: string;
  candidates: string[];
  /** Jev's probability per candidate id; absent until judged */
  probabilities?: Record<string, number>;
}

export interface EditReview {
  model: string;
  at: number;
  /** each check's probability of "yes"; a check is flagged at >= 0.5 */
  checks: { id: string; label: string; p: number }[];
  error?: string;
}

// ---------- Containers ----------

export type ContainerRuntime = 'docker' | 'podman';

export interface ContainerStatus {
  runtime: ContainerRuntime | null;
  state: 'unavailable' | 'missing' | 'stopped' | 'running';
  name: string;
  image?: string;
  ports: { container: number; host: number }[];
  appRunning?: boolean;
  error?: string;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}
