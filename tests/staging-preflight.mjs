// Confirms the hosted Supabase project is the expected, active, and healthy
// target before a deploy workflow mutates anything. DEPLOY_TARGET selects
// staging (default) or production; each refuses a project named for the other.
// Prints only bounded check names and states; never a project reference or
// credential.

const MANAGEMENT_API = "https://api.supabase.com/v1";
const EXPECTED_REGION = "ap-southeast-1";
const REQUIRED_SERVICES = ["db", "rest"];

const TARGETS = {
  staging: { label: "Staging", expected: /staging/i, forbidden: /prod/i, forbiddenLabel: "Production" },
  production: { label: "Production", expected: /prod/i, forbidden: /stag|test|dev/i, forbiddenLabel: "a non-Production environment" },
};

export function assessProject(project, health, target = "staging") {
  const rules = TARGETS[target];
  if (!rules) return { ready: false, reasons: ["unknown deploy target"] };
  const reasons = [];
  const name = String(project?.name ?? "");
  if (project?.status !== "ACTIVE_HEALTHY") reasons.push("project is not ACTIVE_HEALTHY");
  if (project?.region !== EXPECTED_REGION) reasons.push("project region is not Singapore");
  if (!rules.expected.test(name)) reasons.push(`project name does not identify ${rules.label}`);
  if (rules.forbidden.test(name)) reasons.push(`project name looks like ${rules.forbiddenLabel}`);
  const services = new Map((Array.isArray(health) ? health : []).map((item) => [item?.name, item]));
  for (const name of REQUIRED_SERVICES) {
    if (services.get(name)?.healthy !== true) reasons.push(`${name} service is not healthy`);
  }
  return { ready: reasons.length === 0, reasons };
}

async function getJson(path, token) {
  const response = await fetch(`${MANAGEMENT_API}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Management API request failed with status ${response.status}`);
  return response.json();
}

function selfTest() {
  const project = { status: "ACTIVE_HEALTHY", region: EXPECTED_REGION, name: "op4n-staging" };
  const health = [{ name: "db", healthy: true }, { name: "rest", healthy: true }];
  const cases = [
    [project, health, true],
    [{ ...project, status: "INACTIVE" }, health, false],
    [{ ...project, status: "COMING_UP" }, health, false],
    [{ ...project, region: "us-east-1" }, health, false],
    [{ ...project, name: "op4n-production" }, health, false],
    [{ ...project, name: "op4n" }, health, false],
    [project, [{ name: "db", healthy: false }, { name: "rest", healthy: true }], false],
    [project, [], false],
    [null, null, false],
  ];
  const production = { ...project, name: "op4n-production" };
  const productionCases = [
    [production, health, true],
    [{ ...production, name: "op4n-prod" }, health, true],
    [project, health, false],
    [{ ...production, name: "op4n-prod-staging" }, health, false],
    [{ ...production, name: "op4n" }, health, false],
    [{ ...production, region: "us-east-1" }, health, false],
    [{ ...production, status: "INACTIVE" }, health, false],
    [production, [{ name: "db", healthy: true }], false],
  ];
  cases.forEach(([input, services, expected], index) => {
    if (assessProject(input, services).ready !== expected) {
      throw new Error(`staging preflight self-test ${index + 1} failed`);
    }
  });
  productionCases.forEach(([input, services, expected], index) => {
    if (assessProject(input, services, "production").ready !== expected) {
      throw new Error(`production preflight self-test ${index + 1} failed`);
    }
  });
  if (assessProject(project, health, "preview").ready) throw new Error("unknown target was accepted");
  console.log(`PASS deploy preflight self-tests: ${cases.length + productionCases.length + 1} cases`);
}

if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  const ref = process.env.SUPABASE_PROJECT_REF;
  if (!token || !/^[a-z0-9]{20}$/.test(ref ?? "")) {
    throw new Error("SUPABASE_ACCESS_TOKEN and a 20-character SUPABASE_PROJECT_REF are required");
  }
  const project = await getJson(`/projects/${ref}`, token);
  const health = await getJson(
    `/projects/${ref}/health?${REQUIRED_SERVICES.map((name) => `services=${name}`).join("&")}`,
    token,
  );
  const target = process.env.DEPLOY_TARGET || "staging";
  const result = assessProject(project, health, target);
  const label = TARGETS[target]?.label ?? target;
  if (!result.ready) {
    result.reasons.forEach((reason) => console.error(`BLOCKED ${reason}`));
    console.error(`${label} preflight failed; nothing was changed.`);
    process.exit(1);
  }
  console.log(`PASS ${label} preflight: project active, healthy, Singapore, ${label}-named`);
}
