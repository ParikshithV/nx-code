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
}

export interface ProjectInfo {
  id: string;
  name: string;
  root: string;
  settings: ProjectSettings;
  indexedAt?: number;
  stats?: GraphStats;
  indexing?: boolean;
}

// ---------- Agents ----------

/**
 * claude: Claude Agent SDK → local `claude` CLI · codex: Codex SDK → local `codex` CLI (ChatGPT sign-in)
 * openai: any OpenAI-compatible chat completions endpoint with an API key (OpenAI, OpenRouter, Ollama, LM Studio…)
 */
export type ProviderId = 'claude' | 'codex' | 'openai';

export const PROVIDER_LABEL: Record<ProviderId, string> = {
  claude: 'Claude',
  codex: 'ChatGPT (Codex)',
  openai: 'OpenAI-compatible API',
};

export interface ProviderInfo {
  id: ProviderId;
  available: boolean;
  cliPath?: string;
  reason?: string;
}

/** OpenAI-compatible endpoint as the clients see it: the key itself never leaves the daemon. */
export interface OpenAiCompatInfo {
  baseUrl: string;
  model: string;
  /** read the key from this environment variable of the daemon */
  apiKeyEnv?: string;
  /** a key is stored in ~/.flocode/config.json */
  hasKey: boolean;
}

export interface OpenAiCompatInput {
  baseUrl: string;
  model: string;
  /** stored with mode 0600; omit to keep the stored one, "" to remove it */
  apiKey?: string;
  apiKeyEnv?: string;
}

/**
 * The AI switch. flocode works fully without AI: the graph, flows, inspector,
 * editor, edits, containers and runtime overlay are deterministic. AI features
 * (agent chat, summaries, the MCP endpoint) exist only while `active`.
 */
export interface AiState {
  /** AI features are usable right now: configured, switched on, not locked off, at least one provider */
  active: boolean;
  /** onboarding finished (including "no AI") */
  configured: boolean;
  /** the user's on/off switch */
  enabled: boolean;
  /** forced off for this daemon by `--no-ai` / FLOCODE_AI=off; the switch cannot override it */
  locked?: 'flag' | 'env';
  /** providers the user set up, with live availability */
  providers: ProviderInfo[];
  defaultProvider?: ProviderId;
  /** model per CLI provider, e.g. { claude: 'haiku' }; empty = the CLI's default */
  models: Partial<Record<ProviderId, string>>;
  openai?: OpenAiCompatInfo;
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
  /** providers to use; [] means "no AI" */
  providers: ProviderId[];
  defaultProvider?: ProviderId;
  /** model per CLI provider (claude / codex); the OpenAI-compatible model is in `openai` */
  models?: Partial<Record<ProviderId, string>>;
  openai?: OpenAiCompatInput;
  /** defaults to true when providers is non-empty */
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
