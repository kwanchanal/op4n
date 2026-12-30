import { readFileSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { parseDocument } from "yaml";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const failures = [];
const redocly = join(root, "node_modules", ".bin", "redocly");
const dom = new JSDOM("<!doctype html><html><body></body></html>");
Object.defineProperties(globalThis, {
  window: { configurable: true, value: dom.window },
  document: { configurable: true, value: dom.window.document },
  navigator: { configurable: true, value: dom.window.navigator },
});
const { default: mermaid } = await import("mermaid");
mermaid.initialize({ startOnLoad: false });

function fail(message) {
  failures.push(message);
}

function repositoryPath(path) {
  return relative(root, path).replaceAll("\\", "/");
}

function walk(directory) {
  const paths = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if ([".git", ".ci-artifacts", "dist", "node_modules"].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...walk(path));
    else if (entry.isFile()) paths.push(path);
  }
  return paths;
}

function parseYaml(text, label) {
  const document = parseDocument(text, { prettyErrors: true, uniqueKeys: true });
  if (document.errors.length) {
    throw new Error(`${label}: ${document.errors.map((error) => error.message).join("; ")}`);
  }
  return document.toJS({ maxAliasCount: 0 });
}

async function validateMarkdown(paths) {
  let links = 0;
  let diagrams = 0;
  for (const path of paths) {
    const text = readFileSync(path, "utf8");
    const lines = text.split("\n");
    let fence = null;
    let mermaidStart = -1;
    let mermaidBody = [];

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (/\t$/.test(line) || /(?<! ) $/.test(line) || / {3,}$/.test(line)) {
        fail(`${repositoryPath(path)}:${index + 1} has non-Markdown trailing whitespace`);
      }
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})([^`]*)$/);
      if (fenceMatch) {
        if (!fence) {
          fence = fenceMatch[1][0];
          if (fenceMatch[2].trim() === "mermaid") {
            mermaidStart = index + 1;
            mermaidBody = [];
          }
        } else if (line.trim().startsWith(fence.repeat(3))) {
          if (mermaidStart >= 0) {
            const source = mermaidBody.join("\n");
            try {
              await mermaid.parse(source, { suppressErrors: false });
            } catch (error) {
              fail(`${repositoryPath(path)}:${mermaidStart} Mermaid parse failed: ${error.message.split("\n")[0]}`);
            }
            diagrams += 1;
            mermaidStart = -1;
          }
          fence = null;
        }
      } else if (mermaidStart >= 0) {
        mermaidBody.push(line);
      }
    }
    if (fence) fail(`${repositoryPath(path)} has an unclosed code fence`);

    const linkPattern = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    for (const match of text.matchAll(linkPattern)) {
      const target = match[1];
      if (/^(?:https?:|mailto:|#|notion:)/.test(target)) continue;
      const decoded = decodeURIComponent(target.split("#", 1)[0]);
      if (!decoded) continue;
      const resolved = resolve(dirname(path), decoded);
      try {
        statSync(resolved);
      } catch {
        fail(`${repositoryPath(path)} has a missing relative link: ${target}`);
      }
      links += 1;
    }
  }
  console.log(`PASS Markdown policy checks: ${paths.length} files, ${links} relative links`);
  console.log(`PASS Mermaid semantic parsing: ${diagrams} diagrams`);
}

function runRedocly(path, { expectFailure = false } = {}) {
  const result = spawnSync(redocly, ["lint", "--config", "redocly.yaml", path], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (expectFailure) {
    if (result.status === 0) throw new Error(`${repositoryPath(resolve(root, path))} was not rejected by Redocly`);
    return;
  }
  if (result.status !== 0) {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    throw new Error("OpenAPI semantic validation failed");
  }
}

function validateOpenApi(path) {
  runRedocly(repositoryPath(path));
  const api = parseYaml(readFileSync(path, "utf8"), repositoryPath(path));
  if (!String(api.openapi).startsWith("3.1.")) fail("OpenAPI document is not version 3.1");
  const methods = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
  const operations = [];
  for (const [route, pathItem] of Object.entries(api.paths ?? {})) {
    for (const [method, operation] of Object.entries(pathItem ?? {})) {
      if (methods.has(method)) operations.push({ route, method, operation });
    }
  }
  const operationIds = operations.map(({ operation }) => operation.operationId);
  if (operations.length !== 23) fail(`OpenAPI has ${operations.length} operations; expected 23`);
  if (operationIds.some((value) => typeof value !== "string" || !value)) fail("OpenAPI has an operation without operationId");
  if (new Set(operationIds).size !== operationIds.length) fail("OpenAPI operationId values are not unique");
  if (operations.some(({ operation }) => Object.hasOwn(operation.responses ?? {}, "425"))) fail("OpenAPI still declares status 425");
  console.log(`PASS OpenAPI 3.1 semantic validation: ${operations.length} operations, resolved refs/examples/schemas, no status 425`);
}

function validateWorkflow(path, { deploymentReadiness = false } = {}) {
  const text = readFileSync(path, "utf8");
  const workflow = parseYaml(text, repositoryPath(path));
  if (workflow.permissions?.contents !== "read" || Object.keys(workflow.permissions ?? {}).length !== 1) {
    fail(`${repositoryPath(path)} lacks explicit minimum top-level permissions`);
  }
  for (const match of text.matchAll(/uses:\s*([^@\s]+)@([^\s#]+)/g)) {
    if (!/^[0-9a-f]{40}$/.test(match[2])) fail(`${repositoryPath(path)} action ${match[1]} is not pinned to a full SHA`);
  }
  if (/\$\{\{\s*secrets\./.test(text)) fail(`${repositoryPath(path)} references a GitHub secret`);
  if (/^\s*environment:\s*/m.test(text)) fail(`${repositoryPath(path)} could create or use an unprotected GitHub Environment`);
  if (deploymentReadiness) {
    if (workflow.concurrency?.["cancel-in-progress"] !== false) fail(`${repositoryPath(path)} readiness concurrency can cancel an in-progress run`);
    if (!text.includes("READINESS_ONLY") || !text.includes("NOT_DEPLOYED")) fail(`${repositoryPath(path)} does not declare the non-deployment state`);
  } else if (workflow.concurrency?.["cancel-in-progress"] !== true) {
    fail(`${repositoryPath(path)} does not cancel superseded CI runs`);
  }
  console.log(`PASS workflow YAML semantic parse and policy checks: ${repositoryPath(path)}`);
}

// The two deploy workflows are the only workflows allowed to use secrets and a
// GitHub Environment. Each must stay manual, single-target, queued, pinned,
// and keep every secret inside its one protected job. Production must also
// prove Staging evidence for the exact release in its credential-free job.
const OTHER_TARGET = { staging: "production", production: "staging" };

function deployWorkflowFailures(text, workflow, target = "staging") {
  const problems = [];
  if (workflow.permissions?.contents !== "read" || Object.keys(workflow.permissions ?? {}).length !== 1) {
    problems.push("lacks explicit minimum top-level permissions");
  }
  const triggers = Object.keys(workflow.on ?? {});
  if (triggers.length !== 1 || triggers[0] !== "workflow_dispatch") problems.push("must be manual workflow_dispatch only");
  if (workflow.concurrency?.["cancel-in-progress"] !== false) problems.push("deploy concurrency can cancel an in-progress run");
  if (workflow.concurrency?.group !== `deploy-${target}`) problems.push(`concurrency group must be deploy-${target}`);
  if (workflow.env?.DEPLOY_TARGET !== target) problems.push(`DEPLOY_TARGET must be ${target}`);
  if (!String(workflow["run-name"] ?? "").includes("${{ inputs.release_sha }} ${{ inputs.artifact_digest }}")) {
    problems.push("run-name must record the release SHA and artifact digest");
  }
  for (const match of text.matchAll(/uses:\s*([^@\s]+)@([^\s#]+)/g)) {
    if (!/^[0-9a-f]{40}$/.test(match[2])) problems.push(`action ${match[1]} is not pinned to a full SHA`);
  }
  if (new RegExp(`environment:\\s*["']?${OTHER_TARGET[target]}`, "i").test(text)) {
    problems.push(`must not reference the ${OTHER_TARGET[target]} environment`);
  }
  const jobs = Object.entries(workflow.jobs ?? {});
  const protectedJobs = jobs.filter(([, job]) => job.environment !== undefined);
  if (protectedJobs.length !== 1 || protectedJobs[0][1].environment !== target) {
    problems.push(`exactly one job must bind the ${target} environment`);
  }
  for (const [name, job] of jobs) {
    const body = JSON.stringify(job);
    if (/\$\{\{\s*secrets\./.test(body) && job.environment !== target) {
      problems.push(`job ${name} references secrets outside the ${target} environment`);
    }
    if (job.permissions !== undefined) {
      const allowed = job.environment === undefined && target === "production" ? { contents: "read", actions: "read" } : { contents: "read" };
      if (JSON.stringify(job.permissions) !== JSON.stringify(allowed)) problems.push(`job ${name} widens permissions`);
    }
    for (const step of job.steps ?? []) {
      if (String(step.uses ?? "").startsWith("actions/checkout@") && step.with?.["persist-credentials"] !== false) {
        problems.push(`job ${name} checkout persists credentials`);
      }
    }
  }
  const protectedJob = protectedJobs[0]?.[1];
  if (protectedJob && !(protectedJob.needs === "verify-candidate" || protectedJob.needs?.includes?.("verify-candidate"))) {
    problems.push(`${target} job must depend on the credential-free verify-candidate job`);
  }
  if (target === "production") {
    const verify = workflow.jobs?.["verify-candidate"];
    const evidence = (verify?.steps ?? []).find((step) => /Staging deploy of this exact release/.test(step.name ?? ""));
    if (!evidence || !/deploy-staging\.yml\/runs/.test(evidence.run ?? "") || !/display_title == /.test(evidence.run ?? "")) {
      problems.push("verify-candidate must require a successful Staging deploy of the exact SHA and digest");
    }
    if (!/SAFETY_PROVIDER_KEY \(Google Web Risk\) is required/.test(text)) problems.push("Production must refuse to deploy without the Web Risk key");
  }
  return problems;
}

function validateDeployWorkflow(path, target) {
  const text = readFileSync(path, "utf8");
  const workflow = parseYaml(text, repositoryPath(path));
  for (const problem of deployWorkflowFailures(text, workflow, target)) fail(`${repositoryPath(path)} ${problem}`);

  const other = OTHER_TARGET[target];
  const variants = [
    [`${other} environment`, text.replace(`environment: ${target}`, `environment: ${other}`)],
    ["push trigger", text.replace("on:\n  workflow_dispatch:", "on:\n  push:\n  workflow_dispatch:")],
    ["cancel in progress", text.replace("cancel-in-progress: false", "cancel-in-progress: true")],
    ["unpinned action", text.replace(/actions\/checkout@[0-9a-f]{40}/, "actions/checkout@v4")],
    ["secret in verify job", text.replace("REQUESTED_RELEASE_SHA: ${{ inputs.release_sha }}", "REQUESTED_RELEASE_SHA: ${{ secrets.SUPABASE_PROJECT_REF }}")],
    ["run-name without identity", text.replace(/^run-name: .*$/m, "run-name: deploy")],
  ];
  if (target === "production") {
    variants.push(
      ["no Staging evidence", text.replace("Require a recent successful Staging deploy of this exact release", "Look around")],
      ["write permission", text.replace("actions: read", "actions: write")],
      ["optional Web Risk key", text.replace("SAFETY_PROVIDER_KEY (Google Web Risk) is required for Production", "Web Risk key is optional")],
    );
  }
  for (const [label, variant] of variants) {
    if (variant === text) throw new Error(`deploy workflow negative fixture did not apply: ${label}`);
    if (deployWorkflowFailures(variant, parseYaml(variant, label), target).length === 0) {
      throw new Error(`deploy workflow policy did not reject: ${label}`);
    }
  }
  console.log(`PASS ${target} deploy workflow policy and ${variants.length} negative variants: ${repositoryPath(path)}`);
}

async function negativeSelfTests() {
  for (const fixture of [
    "tests/fixtures/invalid/openapi.yaml",
    "tests/fixtures/invalid/openapi-example.yaml",
    "tests/fixtures/invalid/openapi-operation.yaml",
  ]) {
    runRedocly(fixture, { expectFailure: true });
  }

  let mermaidRejected = false;
  try {
    await mermaid.parse(readFileSync(join(root, "tests/fixtures/invalid/mermaid.mmd"), "utf8"), { suppressErrors: false });
  } catch {
    mermaidRejected = true;
  }
  if (!mermaidRejected) throw new Error("malformed Mermaid fixture was not rejected");

  let yamlRejected = false;
  try {
    parseYaml(readFileSync(join(root, "tests/fixtures/invalid/workflow.yml"), "utf8"), "invalid workflow fixture");
  } catch {
    yamlRejected = true;
  }
  if (!yamlRejected) throw new Error("malformed workflow YAML fixture was not rejected");
  console.log("PASS semantic negative fixtures: unresolved ref, invalid example, duplicate operationId, malformed Mermaid, malformed YAML");
}

const markdown = walk(root).filter((path) => extname(path) === ".md");
await validateMarkdown(markdown);
validateOpenApi(join(root, "docs/api/r1-openapi.yaml"));
validateWorkflow(join(root, ".github/workflows/ci.yml"));
validateWorkflow(join(root, ".github/workflows/deployment-readiness.yml"), { deploymentReadiness: true });
validateDeployWorkflow(join(root, ".github/workflows/deploy-staging.yml"), "staging");
validateDeployWorkflow(join(root, ".github/workflows/deploy-production.yml"), "production");
await negativeSelfTests();

if (failures.length) {
  failures.forEach((message) => console.error(`FAIL ${message}`));
  process.exitCode = 1;
} else {
  console.log("PASS Foundation semantic validation and structural policy checks");
}
dom.window.close();
