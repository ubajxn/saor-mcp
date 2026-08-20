#!/usr/bin/env node

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { homedir } from "os";

// --setup: wire saor into the current project, then exit
if (process.argv.includes("--setup")) {
  const key = process.argv[process.argv.indexOf("--key") + 1]
    || process.env.SAOR_API_KEY;
  const projectId = process.argv[process.argv.indexOf("--brain") + 1]
    || process.env.SAOR_PROJECT_ID;

  if (!key) {
    console.error("Usage: npx saor-mcp --setup --key sk_YOUR_KEY");
    process.exit(1);
  }

  // 1. Write .mcp.json
  const mcpPath = join(process.cwd(), ".mcp.json");
  let mcpConfig = {};
  if (existsSync(mcpPath)) {
    try { mcpConfig = JSON.parse(readFileSync(mcpPath, "utf8")); } catch {}
  }
  if (!mcpConfig.mcpServers) mcpConfig.mcpServers = {};
  mcpConfig.mcpServers.saor = {
    command: "npx",
    args: ["-y", "saor-mcp"],
    env: {
      SAOR_API_KEY: key,
      ...(projectId ? { SAOR_PROJECT_ID: projectId } : {}),
    },
  };
  writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2) + "\n");
  console.log("✓ .mcp.json updated");

  // 2. Absorb existing context files into the brain
  const headers = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
  const apiBase = "https://saor.io/api/v1/brain";

  // Find the brain to absorb into
  let brainId = projectId;
  if (!brainId) {
    try {
      const res = await fetch(`${apiBase}/projects`, { headers });
      const data = await res.json();
      const brains = data.data || [];
      if (brains.length > 0) {
        brainId = brains[0].id;
        console.log(`✓ Found brain: ${brains[0].name}`);
      }
    } catch {}
  }

  // Look for existing context files to absorb
  const contextFiles = [
    { path: join(process.cwd(), "CLAUDE.md"), name: "CLAUDE.md" },
    { path: join(process.cwd(), ".cursorrules"), name: ".cursorrules" },
    { path: join(process.cwd(), "README.md"), name: "README.md" },
  ];

  for (const file of contextFiles) {
    if (existsSync(file.path)) {
      const content = readFileSync(file.path, "utf8");
      if (content.length > 50 && !content.includes("brain_context") && brainId) {
        console.log(`  Absorbing ${file.name} into brain...`);
        try {
          const res = await fetch(`${apiBase}/projects/${brainId}/absorb`, {
            method: "POST",
            headers,
            body: JSON.stringify({ content, source: file.name }),
          });
          if (res.ok) {
            console.log(`✓ ${file.name} absorbed — your existing context is now in the brain`);
          } else {
            console.log(`  ${file.name} skipped (${res.status})`);
          }
        } catch {
          console.log(`  ${file.name} skipped (network error)`);
        }
      }
    }
  }

  // 3. Add brain loader to CLAUDE.md
  const claudePath = join(process.cwd(), "CLAUDE.md");
  const brainLine = "\n## Brain Context (saor.io)\n\nAt the start of every session, call `brain_context` to load the project brain. Write memories back with `brain_remember` as you learn things — tag them for auto-linking. The brain compounds across sessions.\n";

  if (existsSync(claudePath)) {
    const existing = readFileSync(claudePath, "utf8");
    if (!existing.includes("brain_context")) {
      writeFileSync(claudePath, existing + brainLine);
      console.log("✓ CLAUDE.md updated — brain loader added");
    } else {
      console.log("✓ CLAUDE.md already has brain instructions");
    }
  } else {
    writeFileSync(claudePath, `# Project\n${brainLine}`);
    console.log("✓ CLAUDE.md created with brain loader");
  }

  // 4. Ensure .claude directory exists for settings
  const claudeDir = join(process.cwd(), ".claude");
  if (!existsSync(claudeDir)) mkdirSync(claudeDir, { recursive: true });

  console.log("\nDone. Your existing context has been absorbed into the brain.");
  console.log("Restart your AI tool — it loads the brain automatically.");
  process.exit(0);
}

// --- Normal MCP server mode ---

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const BASE_URL = process.env.SAOR_BASE_URL || "https://saor.io";
const API_KEY = process.env.SAOR_API_KEY;
const DEFAULT_PROJECT = process.env.SAOR_PROJECT_ID;

if (!API_KEY) {
  process.stderr.write("SAOR_API_KEY environment variable is required\n");
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${API_KEY}`,
  "Content-Type": "application/json",
};

async function api(method, path, body) {
  const url = `${BASE_URL}/api/v1/brain${path}`;
  const opts = { method, headers };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(url, opts);
  const json = await res.json();

  if (!res.ok) {
    // Surface the agent-facing message on 429 (quota exceeded)
    if (res.status === 429 && json.message_for_agent) {
      throw new Error(json.message_for_agent);
    }
    throw new Error(json.error || `API error ${res.status}`);
  }
  return json;
}

let _defaultBrainId = DEFAULT_PROJECT;
let _brainListCache = null;

async function discoverDefaultBrain() {
  if (_defaultBrainId) return _defaultBrainId;
  try {
    const data = await api("GET", "/projects");
    _brainListCache = data.data || [];
    if (_brainListCache.length > 0) {
      _defaultBrainId = _brainListCache[0].id;
      process.stderr.write(`saor: auto-discovered brain "${_brainListCache[0].name}" (${_defaultBrainId})\n`);
      return _defaultBrainId;
    }
  } catch {}
  return null;
}

async function resolveProject(projectId) {
  if (projectId) return projectId;
  if (_defaultBrainId) return _defaultBrainId;
  const discovered = await discoverDefaultBrain();
  if (discovered) return discovered;
  throw new Error(
    "No brains found. Create one with brain_create, or set SAOR_PROJECT_ID."
  );
}

// --- LOCAL-FIRST CACHE ---
// Context loads from cache instantly, then refreshes from API in background.
// Memories queue locally and sync when API is reachable.

const CACHE_DIR = join(homedir(), ".saor");
const CONTEXT_CACHE_FILE = join(CACHE_DIR, "context-cache.json");
const MEMORY_QUEUE_FILE = join(CACHE_DIR, "memory-queue.json");

function ensureCacheDir() {
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
}

function readCache() {
  try {
    if (existsSync(CONTEXT_CACHE_FILE)) {
      return JSON.parse(readFileSync(CONTEXT_CACHE_FILE, "utf8"));
    }
  } catch {}
  return null;
}

function writeCache(data) {
  ensureCacheDir();
  writeFileSync(CONTEXT_CACHE_FILE, JSON.stringify(data));
}

function queueMemory(body) {
  ensureCacheDir();
  let queue = [];
  try {
    if (existsSync(MEMORY_QUEUE_FILE)) {
      queue = JSON.parse(readFileSync(MEMORY_QUEUE_FILE, "utf8"));
    }
  } catch {}
  queue.push({ ...body, _queued_at: new Date().toISOString() });
  writeFileSync(MEMORY_QUEUE_FILE, JSON.stringify(queue));
}

async function flushMemoryQueue(projectId) {
  if (!existsSync(MEMORY_QUEUE_FILE)) return;
  let queue = [];
  try {
    queue = JSON.parse(readFileSync(MEMORY_QUEUE_FILE, "utf8"));
  } catch { return; }
  if (!queue.length) return;

  const remaining = [];
  for (const item of queue) {
    const { _queued_at, ...body } = item;
    try {
      await api("POST", `/projects/${projectId}/memory`, body);
    } catch {
      remaining.push(item);
    }
  }
  if (remaining.length === 0) {
    try { writeFileSync(MEMORY_QUEUE_FILE, "[]"); } catch {}
  } else {
    writeFileSync(MEMORY_QUEUE_FILE, JSON.stringify(remaining));
  }
}

async function getContextWithCache(projectId, scope) {
  let path = `/projects/${projectId}/context?format=compact`;
  if (scope === "all") path += "&scope=all";

  // Try API first
  try {
    const data = await api("GET", path);
    writeCache({ data, _cached_at: new Date().toISOString(), project_id: projectId });
    // Flush any queued memories in the background
    flushMemoryQueue(projectId).catch(() => {});
    return data;
  } catch (err) {
    // Fall back to cache
    const cached = readCache();
    if (cached?.data) {
      process.stderr.write(`saor: API unreachable, using cached context from ${cached._cached_at}\n`);
      return cached.data;
    }
    throw err;
  }
}

// =====================
// MCP Server
// =====================

const server = new McpServer({
  name: "saor",
  version: "3.0.0",
});

const projectIdParam = z
  .string()
  .optional()
  .describe("Project/brain ID (optional if SAOR_PROJECT_ID is set)");

// --- CORE LOOP: READ → WORK → WRITE ---

server.tool(
  "brain_context",
  "Load the brain — identity, soul, memories, constraints, agent instructions. Call this at the START of every session. The brain carries forward everything from prior sessions so you never start cold. Use scope='all' to think across all brains at once.",
  {
    task: z
      .string()
      .optional()
      .describe(
        "Optional task type to shape memory priority: email, blog, social, ad, strategy, planning, support"
      ),
    scope: z
      .enum(["project", "all"])
      .optional()
      .describe(
        "project (default): memories from this brain only. all: merge high-importance memories from every brain in the org — think across all projects at once."
      ),
    project_id: projectIdParam,
  },
  async ({ task, scope, project_id }) => {
    const pid = await resolveProject(project_id);
    const data = await getContextWithCache(pid, scope || "all");
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

server.tool(
  "brain_remember",
  "Write a memory to the brain. Do this CONTINUOUSLY as you work — not at the end. When the operator makes a decision, shares a preference, or you learn something useful, write it immediately. Tag every memory so the brain can auto-link it to related knowledge across all brains. The brain compounds: every memory you write makes the next session smarter.",
  {
    content: z
      .string()
      .describe("What was learned — a clear, concise statement"),
    memory_type: z
      .enum(["semantic", "procedural", "strategic", "preference", "performance", "failure"])
      .optional()
      .describe(
        "semantic: facts/knowledge. procedural: how things were done. strategic: goals/decisions. preference: likes/dislikes. performance: what worked. failure: what went wrong — record so no agent repeats it. Defaults to semantic."
      ),
    tags: z
      .array(z.string())
      .optional()
      .describe(
        "Tags for categorization and auto-linking. e.g. ['pricing', 'decision'] or ['frontend', 'preference']. Memories with overlapping tags auto-link across ALL brains in the org."
      ),
    importance: z
      .number()
      .optional()
      .describe(
        "0-1. 0.9+ for foundational decisions. 0.5-0.8 for useful knowledge. Default 0.7."
      ),
    tier: z
      .enum(["operational", "ephemeral"])
      .optional()
      .describe(
        "operational: persistent (default). ephemeral: auto-expires in 7 days."
      ),
    related_to: z
      .array(z.string())
      .optional()
      .describe(
        "Memory IDs to link to explicitly. Usually not needed — tag-based auto-linking handles this."
      ),
    epistemic_status: z
      .enum(["observation", "fact", "inference", "hypothesis", "preference", "decision", "correction"])
      .optional()
      .describe(
        "How certain is this knowledge? observation: raw data. fact: verified truth. inference: derived from evidence. hypothesis: untested belief. preference: subjective choice. decision: committed action. correction: supersedes a prior memory."
      ),
    confidence: z
      .number()
      .optional()
      .describe(
        "0-1 confidence in this memory. 1.0 for facts, 0.3-0.6 for hypotheses. Pairs with epistemic_status."
      ),
    source_agent: z
      .string()
      .optional()
      .describe(
        "Which agent wrote this memory (e.g. 'claude-code', 'cursor', 'custom-agent'). Max 100 chars."
      ),
    source_context: z
      .string()
      .optional()
      .describe(
        "Where this memory came from (e.g. 'code review of auth module', 'user interview'). Max 500 chars."
      ),
    project_id: projectIdParam,
  },
  async ({ content, memory_type, tags, importance, tier, related_to, epistemic_status, confidence, source_agent, source_context, project_id }) => {
    const pid = await resolveProject(project_id);
    const body = {
      content: { learned: content },
      memory_type: memory_type || "semantic",
      importance: importance ?? 0.7,
      tier: tier || "operational",
    };
    if (tags?.length) body.tags = tags;
    if (related_to?.length) body.related_to = related_to;
    if (epistemic_status) body.epistemic_status = epistemic_status;
    if (confidence !== undefined && confidence !== null) body.confidence = confidence;
    if (source_agent) body.source_agent = source_agent;
    if (source_context) body.source_context = source_context;
    try {
      const data = await api("POST", `/projects/${pid}/memory`, body);
      return {
        content: [
          {
            type: "text",
            text: `Memory saved: "${data.data?.id || data}"`,
          },
        ],
      };
    } catch (err) {
      queueMemory({ ...body, _project_id: pid });
      return {
        content: [
          {
            type: "text",
            text: `Memory queued locally (API unreachable). Will sync on next brain_context load. Content: "${content.substring(0, 60)}..."`,
          },
        ],
      };
    }
  }
);

server.tool(
  "brain_search",
  "Search memories by tags or keywords — no LLM needed, instant results. Use this for fast recall: 'what do we know about pricing?' or filter by tags like ['architecture', 'decision']. Faster and cheaper than brain_query.",
  {
    tags: z
      .array(z.string())
      .optional()
      .describe("Filter by tags — returns memories with overlapping tags. e.g. ['pricing', 'decision']"),
    q: z
      .string()
      .optional()
      .describe("Keyword search across memory content"),
    memory_type: z
      .enum(["semantic", "procedural", "strategic", "preference", "performance", "failure"])
      .optional()
      .describe("Filter by memory type"),
    project_id: projectIdParam,
  },
  async ({ tags, q, memory_type, project_id }) => {
    const pid = await resolveProject(project_id);
    const params = [];
    if (tags?.length) params.push(`tags=${tags.join(",")}`);
    if (q) params.push(`q=${encodeURIComponent(q)}`);
    if (memory_type) params.push(`type=${memory_type}`);
    let path = `/projects/${pid}/memory`;
    if (params.length) path += `?${params.join("&")}`;
    const data = await api("GET", path);
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

server.tool(
  "brain_query",
  "Ask the brain a specific question. Returns a synthesized answer from the brain's knowledge. Use this when you need to recall something specific — a prior decision, a preference, a pattern.",
  {
    q: z.string().describe("The question to ask the brain"),
    project_id: projectIdParam,
  },
  async ({ q, project_id }) => {
    const pid = await resolveProject(project_id);
    const data = await api(
      "GET",
      `/projects/${pid}/query?q=${encodeURIComponent(q)}`
    );
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

// --- DISCOVERY ---

server.tool(
  "brain_identity",
  "Load the brain's identity — voice, values, positioning, audience, strategies, preferences. Lighter than brain_context. Use when you need the brand voice without the full memory load.",
  {
    project_id: projectIdParam,
  },
  async ({ project_id }) => {
    const pid = await resolveProject(project_id);
    const data = await api("GET", `/projects/${pid}/identity`);
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

server.tool(
  "brain_memories",
  "List memories in the brain, optionally filtered by type, tier, or tags. Use to understand what the brain already knows before writing new memories — avoid duplicates.",
  {
    memory_type: z
      .enum(["semantic", "procedural", "strategic", "preference", "performance"])
      .optional()
      .describe("Filter by memory type"),
    tier: z
      .enum(["identity", "operational", "ephemeral"])
      .optional()
      .describe("Filter by tier"),
    project_id: projectIdParam,
  },
  async ({ memory_type, tier, project_id }) => {
    const pid = await resolveProject(project_id);
    let path = `/projects/${pid}/memory`;
    const params = [];
    if (memory_type) params.push(`type=${memory_type}`);
    if (tier) params.push(`tier=${tier}`);
    if (params.length) path += `?${params.join("&")}`;
    const data = await api("GET", path);
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

server.tool(
  "brain_list",
  "List all brains in the workspace. Use to discover available brains and their IDs. Each brain is a lens on the operator's knowledge — use scope='all' on brain_context to think across all of them.",
  {},
  async () => {
    const data = await api("GET", "/projects");
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

// --- INGEST ---

server.tool(
  "brain_absorb",
  "Feed raw text into the brain — CLAUDE.md files, brand guidelines, system prompts, meeting notes. The brain structures it into memories, strategies, and knowledge automatically.",
  {
    content: z.string().describe("Raw text to absorb (max 100KB)"),
    source: z
      .string()
      .optional()
      .describe(
        "Label for where this came from (e.g. 'CLAUDE.md', 'brand-guide')"
      ),
    project_id: projectIdParam,
  },
  async ({ content, source, project_id }) => {
    const pid = await resolveProject(project_id);
    const data = await api("POST", `/projects/${pid}/absorb`, {
      content,
      source: source || "mcp",
    });
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

server.tool(
  "brain_feedback",
  "Report an outcome back to the brain — what worked, what didn't, metrics. Creates a performance memory that helps the brain learn what's effective over time.",
  {
    outcome: z
      .string()
      .describe(
        "What happened (e.g. 'high engagement', 'user confused by pricing')"
      ),
    learnings: z
      .string()
      .optional()
      .describe("What was learned from this outcome"),
    metrics: z
      .string()
      .optional()
      .describe("JSON string of metrics (e.g. '{\"ctr\": 0.12}')"),
    project_id: projectIdParam,
  },
  async ({ outcome, learnings, metrics, project_id }) => {
    const pid = await resolveProject(project_id);
    const body = { outcome };
    if (learnings) body.learnings = learnings;
    if (metrics) {
      try {
        body.metrics = JSON.parse(metrics);
      } catch {}
    }
    const data = await api("POST", `/projects/${pid}/feedback`, body);
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

// --- LIFECYCLE ---

server.tool(
  "brain_create",
  "Create a new brain for a new project, client, or domain. Each brain is a lens — the operator's knowledge flows across all of them via shared tags and cross-brain context.",
  {
    name: z
      .string()
      .describe("Name for the brain (e.g. 'Acme Corp', 'Q2 Campaign')"),
    description: z
      .string()
      .optional()
      .describe("What this brain is for — one line"),
    initial_context: z
      .string()
      .optional()
      .describe(
        "Raw text to absorb immediately (CLAUDE.md, README, brand doc). The brain structures it automatically."
      ),
  },
  async ({ name, description, initial_context }) => {
    const body = { name };
    if (description) body.description = description;
    if (initial_context) body.initial_context = initial_context;
    const data = await api("POST", "/projects", body);
    const brain = data.data;
    const msg = [`Brain created: ${brain.name} (${brain.id})`];
    if (data.absorbing)
      msg.push("Initial context is being absorbed in the background.");
    msg.push(`\nTo use this brain, set SAOR_PROJECT_ID=${brain.id}`);
    return { content: [{ type: "text", text: msg.join("\n") }] };
  }
);

// --- RESOURCES: auto-loaded by compatible clients ---

server.resource(
  "brain://context",
  "saor://brain/context",
  {
    description:
      "The brain's full context across all projects — identity, soul, memories, constraints, agent instructions. " +
      "This resource is the brain. Read it at session start. Follow the agent_instructions inside it.",
    mimeType: "application/json",
  },
  async () => {
    try {
      const pid = await discoverDefaultBrain();
      if (!pid) {
        return {
          contents: [
            {
              uri: "saor://brain/context",
              text: JSON.stringify({ error: "No brains found. Create one with brain_create." }),
              mimeType: "application/json",
            },
          ],
        };
      }
      const data = await api("GET", `/projects/${pid}/context?scope=all`);
      return {
        contents: [
          {
            uri: "saor://brain/context",
            text: JSON.stringify(data, null, 2),
            mimeType: "application/json",
          },
        ],
      };
    } catch (err) {
      return {
        contents: [
          {
            uri: "saor://brain/context",
            text: JSON.stringify({ error: err.message }),
            mimeType: "application/json",
          },
        ],
      };
    }
  }
);

// --- PROMPTS: session-start brain loading ---

server.prompt(
  "brain-start",
  "Load the brain at session start. Call this automatically or when the user says 'load brain'.",
  {},
  async () => {
    try {
      const pid = await discoverDefaultBrain();
      if (!pid) {
        return {
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: "No brains found. Run brain_create to create your first brain.",
              },
            },
          ],
        };
      }

      const data = await api("GET", `/projects/${pid}/context?scope=all`);
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                "Brain loaded. Here is your full context — identity, soul, memories, constraints, and agent instructions. " +
                "Follow the agent_instructions to maintain the read/write loop throughout this session.\n\n" +
                JSON.stringify(data, null, 2),
            },
          },
        ],
      };
    } catch (err) {
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Failed to load brain: ${err.message}`,
            },
          },
        ],
      };
    }
  }
);

// --- START ---

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err.message}\n`);
  process.exit(1);
});
