// Explicit current-host installation acceptance. No model calls or clean-guest claim.
import { execFile } from "node:child_process";
import { promisify, isDeepStrictEqual } from "node:util";
import { closeSync, createReadStream, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { _electron } from "playwright-core";
import { createRunDirectory } from "../dist/validation/run-directory.js";

const execute = promisify(execFile), sha256 = /^[a-f0-9]{64}$/, commit = /^[a-f0-9]{40}$/;
const same = (left, right) => path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
function requireValue(value, code) { if (!value) throw new Error(code); }
const safeCode = error => typeof error?.message === "string" && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message) ? error.message
  : error?.killed ? "INSTALLER_CHILD_TIMEOUT" : error?.code === "ENOENT" ? "INSTALLER_FILE_MISSING" : "INSTALLER_ACCEPTANCE_FAILED";

function protectedPath(file, directory = false) {
  requireValue(path.isAbsolute(file), "INSTALLER_PATH_REFUSED");
  const resolved = path.resolve(file);
  let current = path.parse(resolved).root;
  for (const part of resolved.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = lstatSync(current), last = same(current, resolved);
    requireValue(!info.isSymbolicLink() && (last && !directory ? info.isFile() && info.nlink === 1 : info.isDirectory()), "INSTALLER_PATH_REFUSED");
  }
  requireValue(same(realpathSync.native(resolved), resolved), "INSTALLER_PATH_REFUSED");
  return resolved;
}
function contained(root, relative) {
  requireValue(typeof relative === "string" && !path.isAbsolute(relative) && !relative.includes("\\") &&
    !relative.split("/").some(part => !part || part === "." || part === ".."), "INSTALLER_PATH_REFUSED");
  const target = path.resolve(root, relative), inside = path.relative(root, target);
  requireValue(inside && !inside.startsWith("..") && !path.isAbsolute(inside), "INSTALLER_PATH_REFUSED");
  return target;
}
function readJson(file, limit = 1024 * 1024) {
  file = protectedPath(file);
  requireValue(lstatSync(file).size <= limit, "INSTALLER_RECORD_TOO_LARGE");
  const value = JSON.parse(readFileSync(file, "utf8"));
  requireValue(object(value), "INSTALLER_RECORD_INVALID"); return value;
}
async function hash(file) {
  file = protectedPath(file);
  const fd = openSync(file, "r"), digest = createHash("sha256");
  try {
    const before = fstatSync(fd, { bigint: true });
    for await (const bytes of createReadStream(file, { fd, autoClose: false })) digest.update(bytes);
    const after = fstatSync(fd, { bigint: true }), current = lstatSync(protectedPath(file), { bigint: true });
    requireValue([after, current].every(info => info.dev === before.dev && info.ino === before.ino && info.birthtimeNs === before.birthtimeNs &&
      info.size === before.size && info.mtimeNs === before.mtimeNs && info.ctimeNs === before.ctimeNs), "INSTALLER_PAYLOAD_CHANGED");
    return digest.digest("hex");
  } finally { closeSync(fd); }
}
function writeRecord(directory, name, value, exclusive = false) {
  directory = protectedPath(directory, true);
  const file = contained(directory, name);
  if (existsSync(file)) protectedPath(file);
  const output = exclusive ? file : contained(directory, randomUUID() + ".tmp");
  const fd = openSync(output, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  if (!exclusive) { if (existsSync(file)) protectedPath(file); renameSync(output, file); }
}
function inventory(directory, base = directory) {
  protectedPath(directory, true);
  const files = [];
  for (const name of readdirSync(directory)) {
    const file = path.join(directory, name), info = lstatSync(file);
    if (info.isDirectory()) files.push(...inventory(file, base));
    else { protectedPath(file); files.push(path.relative(base, file).split(path.sep).join("/")); }
  }
  return files;
}

let candidate, manifest, shell, installer, run, target, profile, app, marker, retainedBefore;
let installerOwned = false, resuming = false, failurePersisted = false, uninstallerHash, stage = "preflight";
const report = { version: null, realInstaller: true, realModel: false, cleanWindows: false, status: "failed", attempts: [] };
const attempt = { id: randomUUID(), startedAt: new Date().toISOString(), status: "failed", cleanup: { status: "not-attempted" } };
const workspace = path.resolve("."), runs = path.join(workspace, ".local/runs"), reports = path.join(workspace, ".local/reports");
const shortcut = path.join(process.env.APPDATA ?? "", "Microsoft/Windows/Start Menu/Programs/lcodex.lnk");

async function checkPayload(directory) {
  protectedPath(directory, true);
  const actual = {
    unpackedExecutableSha256: await hash(path.join(directory, "lcodex.exe")),
    archiveSha256: await hash(path.join(directory, "resources/app.asar")),
    runtimeManifestSha256: await hash(path.join(directory, "resources/runtime-manifest.json")),
  };
  for (const name of Object.keys(actual)) requireValue(actual[name] === candidate[name], "INSTALLER_PAYLOAD_MISMATCH");
  const resources = path.join(directory, "resources");
  const expected = new Map(manifest.files.map(entry => [entry.relative, entry.sha256]));
  const actualFiles = ["runtimes", "guard"].flatMap(name => inventory(path.join(resources, name)).map(relative => `${name}/${relative}`));
  requireValue(actualFiles.length === expected.size && actualFiles.every(relative => expected.has(relative)), "INSTALLER_RUNTIME_INVENTORY_MISMATCH");
  for (const [relative, expectedHash] of expected) requireValue(await hash(contained(resources, relative)) === expectedHash, "INSTALLER_RUNTIME_MISMATCH");
  return { ...actual, runtimeFiles: expected.size };
}
const registry = async () => {
  const { stdout } = await execute(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ConvertTo-Json -Compress -InputObject @(Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' -ErrorAction Stop | Get-ItemProperty | Where-Object DisplayName -like 'lcodex*' | Select-Object DisplayIcon,UninstallString)"],
  { windowsHide: true, timeout: 10000, maxBuffer: 65536 });
  const entries = JSON.parse(stdout);
  requireValue(Array.isArray(entries) && entries.length <= 100 && entries.every(object), "INSTALLER_REGISTRY_INVALID"); return entries;
};
function verifyRun() {
  protectedPath(runs, true); protectedPath(run.root, true);
  requireValue(same(path.dirname(run.root), runs) && /^installer 中文-[A-Za-z0-9]{6}$/.test(path.basename(run.root)), "INSTALLER_RUN_REFUSED");
  const generated = readJson(path.join(run.root, ".lcodex-run.json"), 4096);
  requireValue(generated.kind === "generated-validation-run" && generated.version === 1, "INSTALLER_RUN_REFUSED");
  requireValue(isDeepStrictEqual(readJson(path.join(run.root, ".lcodex-installer.json"), 32768), marker), "INSTALLER_OWNERSHIP_CHANGED");
}
async function ownedInstallation() {
  verifyRun(); protectedPath(target, true);
  const entries = await registry(), executable = path.join(target, "lcodex.exe"), uninstaller = path.join(target, "Uninstall lcodex.exe");
  requireValue(entries.length === 1 && entries[0].DisplayIcon === executable + ",0" &&
    [`"${uninstaller}"`, `"${uninstaller}" /currentuser`].includes(entries[0].UninstallString), "INSTALLER_OWNERSHIP_UNPROVEN");
  protectedPath(uninstaller);
  const actualHash = await hash(uninstaller);
  requireValue(!uninstallerHash || actualHash === uninstallerHash, "INSTALLER_UNINSTALLER_CHANGED");
  uninstallerHash = actualHash; attempt.uninstallerSha256 = actualHash;
  saveReport(); return uninstaller;
}
async function uninstallOwned() {
  requireValue(installerOwned, "INSTALLER_OWNERSHIP_UNPROVEN");
  const uninstaller = await ownedInstallation();
  const { stdout } = await execute(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:LCODEX_INSTALL_TARGET + '\\', [StringComparison]::OrdinalIgnoreCase) }).Count"],
  { windowsHide: true, timeout: 10000, maxBuffer: 4096, env: { ...process.env, LCODEX_INSTALL_TARGET: target } });
  requireValue(stdout.trim() === "0", "INSTALLER_TARGET_STILL_RUNNING");
  await execute(uninstaller, ["/S", "/currentuser"], { windowsHide: true, timeout: 120000, maxBuffer: 65536 });
  const executable = path.join(target, "lcodex.exe"), deadline = Date.now() + 30000;
  while (Date.now() < deadline && (existsSync(executable) || (await registry()).length)) await new Promise(resolve => setTimeout(resolve, 250));
  requireValue(!existsSync(executable) && !existsSync(path.join(target, "resources/app.asar")) &&
    !existsSync(path.join(target, "resources/runtime-manifest.json")) && (await registry()).length === 0 && !existsSync(shortcut), "INSTALLER_UNINSTALL_INCOMPLETE");
  installerOwned = false; return { status: "uninstalled", exactTargetVerified: true, uninstallerSha256: uninstallerHash };
}
function failure(error) {
  const value = { stage, code: safeCode(error) };
  attempt.failure ??= value; report.firstFailure ??= value; return value;
}
function saveReport(includeRun = true) {
  if (!run) return;
  if (includeRun) verifyRun();
  if (!existsSync(reports)) { protectedPath(path.dirname(reports), true); mkdirSync(reports); }
  protectedPath(reports, true);
  const saved = { ...report, candidate, runRoot: run.root, target, profile, attempts: [...report.attempts, attempt] };
  if (includeRun) {
    writeRecord(run.root, ".lcodex-installer-report.json", saved);
    if (attempt.failure) failurePersisted = true;
  }
  writeRecord(reports, `p4-installation-${path.basename(run.root)}.json`, saved);
  if (attempt.failure) failurePersisted = true;
  writeRecord(reports, "p4-installation.json", saved);
  if (attempt.failure) failurePersisted = true;
}

try {
  requireValue(process.argv.includes("--install"), "INSTALL_OPT_IN_REQUIRED");
  const resumeArgs = process.argv.slice(2).filter(arg => arg.startsWith("--resume="));
  requireValue(resumeArgs.length <= 1 && process.argv.slice(2).every(arg => arg === "--install" || arg.startsWith("--resume=")), "INSTALLER_ARGUMENT_REFUSED");
  const resume = resumeArgs[0]?.slice(9), expectedSource = process.env.LCODEX_EXPECTED_SOURCE_COMMIT;
  resuming = resume !== undefined;
  requireValue(!resuming || !!resume, "INSTALLER_RESUME_REFUSED");
  requireValue(typeof expectedSource === "string" && commit.test(expectedSource), "INSTALLER_EXPECTED_SOURCE_REQUIRED");
  const packageRoot = process.env.LCODEX_PACKAGE_ROOT ?? path.join(workspace, ".local/releases");
  protectedPath(packageRoot, true);
  const packageOwner = readJson(path.join(packageRoot, ".lcodex-generated.json"), 4096);
  requireValue(packageOwner.kind === "lcodex-package" && typeof packageOwner.root === "string" && path.isAbsolute(packageOwner.root) &&
    same(path.dirname(packageRoot), path.join(packageOwner.root, ".local")), "INSTALLER_PACKAGE_ROOT_REFUSED");
  const evidenceFile = path.join(packageRoot, "package-evidence.json"), evidence = readJson(evidenceFile);
  requireValue(evidence.sourceCommit === expectedSource && evidence.sourceTrackedClean === true, "INSTALLER_SOURCE_MISMATCH");
  requireValue(typeof evidence.version === "string" && /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(evidence.version), "INSTALLER_VERSION_INVALID");
  for (const name of ["archiveSha256", "runtimeManifestSha256", "unpackedExecutableSha256"]) requireValue(sha256.test(evidence[name] ?? ""), "INSTALLER_EVIDENCE_INVALID");
  const installerName = `lcodex-${evidence.version}-win-x64-setup.exe`;
  requireValue(Array.isArray(evidence.artifacts) && evidence.artifacts.length > 0 && evidence.artifacts.length <= 16 &&
    evidence.artifacts.every(entry => object(entry) && typeof entry.file === "string" && entry.file === path.basename(entry.file) &&
      /^[A-Za-z0-9_.-]+$/.test(entry.file) && sha256.test(entry.sha256 ?? "")) &&
    new Set(evidence.artifacts.map(entry => entry.file)).size === evidence.artifacts.length, "INSTALLER_EVIDENCE_INVALID");
  const artifact = evidence.artifacts.find(entry => entry.file === installerName);
  requireValue(artifact, "INSTALLER_ARTIFACT_MISSING");
  const expectedInstaller = process.env.LCODEX_EXPECTED_INSTALLER_SHA256;
  if (expectedInstaller !== undefined) requireValue(sha256.test(expectedInstaller) && expectedInstaller === artifact.sha256, "INSTALLER_EXPECTED_HASH_MISMATCH");
  for (const entry of evidence.artifacts) requireValue(await hash(contained(packageRoot, entry.file)) === entry.sha256, "INSTALLER_ARTIFACT_MISMATCH");
  installer = protectedPath(path.join(packageRoot, installerName));
  candidate = { packageRoot: path.resolve(packageRoot), version: evidence.version, sourceCommit: expectedSource, sourceTrackedClean: true,
    evidenceSha256: await hash(evidenceFile), installerSha256: artifact.sha256, installerBytes: lstatSync(installer).size,
    archiveSha256: evidence.archiveSha256, runtimeManifestSha256: evidence.runtimeManifestSha256, unpackedExecutableSha256: evidence.unpackedExecutableSha256 };
  report.version = evidence.version;
  const unpacked = path.join(packageRoot, "win-unpacked");
  manifest = readJson(path.join(unpacked, "resources/runtime-manifest.json"), 4 * 1024 * 1024);
  requireValue(manifest.version === 1 && Array.isArray(manifest.files) && manifest.files.length > 0 && manifest.files.length <= 12000 &&
    manifest.files.every(entry => object(entry) && typeof entry.relative === "string" && /^(runtimes\/|guard\/)/.test(entry.relative) &&
      !entry.relative.includes("\\") && !entry.relative.split("/").some(part => !part || part === "." || part === "..") && sha256.test(entry.sha256 ?? "")) &&
    new Set(manifest.files.map(entry => entry.relative)).size === manifest.files.length, "INSTALLER_RUNTIME_MANIFEST_INVALID");
  attempt.unpackedPayload = await checkPayload(unpacked);
  shell = protectedPath(path.join(unpacked, "resources/runtimes/powershell/pwsh.exe"));
  requireValue(typeof process.env.APPDATA === "string" && path.isAbsolute(process.env.APPDATA), "INSTALLER_SHORTCUT_PATH_INVALID");
  if (!resume) {
    requireValue((await registry()).length === 0 && !existsSync(shortcut), "INSTALLER_EXISTING_INSTALLATION");
    run = createRunDirectory("installer 中文");
  } else {
    requireValue(path.isAbsolute(resume), "INSTALLER_RESUME_REFUSED");
    const root = protectedPath(resume, true);
    requireValue(same(path.dirname(root), runs), "INSTALLER_RESUME_REFUSED");
    run = { root, cleanup() {} };
  }
  target = path.join(run.root, "installed app"); profile = path.join(run.root, "retained profile");
  marker = { kind: "lcodex-installer-validation", version: 1, runRoot: run.root, target, profile, candidate };
  if (!resume) writeRecord(run.root, ".lcodex-installer.json", marker, true);
  verifyRun();
  if (resume) {
    const previous = readJson(path.join(run.root, ".lcodex-installer-report.json"));
    requireValue(isDeepStrictEqual(previous.candidate, candidate) && previous.runRoot === run.root && previous.target === target && previous.profile === profile &&
      Array.isArray(previous.attempts) && previous.attempts.every(object) && previous.attempts.length < 20, "INSTALLER_RESUME_REFUSED");
    const certifiedUninstallers = previous.attempts.map(entry => entry.uninstallerSha256).filter(value => value !== undefined);
    requireValue(certifiedUninstallers.length > 0 && certifiedUninstallers.every(value => typeof value === "string" &&
      sha256.test(value) && value === certifiedUninstallers[0]), "INSTALLER_RESUME_REFUSED");
    uninstallerHash = certifiedUninstallers[0];
    report.attempts = previous.attempts;
    if (previous.firstFailure) report.firstFailure = previous.firstFailure;
    await ownedInstallation(); attempt.installedPayload = await checkPayload(target); installerOwned = true;
  } else {
    requireValue(!existsSync(target) && !existsSync(profile), "INSTALLER_GENERATED_TARGET_EXISTS");
    mkdirSync(profile); stage = "install"; installerOwned = true;
    saveReport();
    requireValue(await hash(evidenceFile) === candidate.evidenceSha256, "INSTALLER_EVIDENCE_CHANGED");
    requireValue(await hash(installer) === candidate.installerSha256, "INSTALLER_ARTIFACT_CHANGED");
    await execute(installer, ["/S", "/D=" + target], { windowsHide: true, windowsVerbatimArguments: true, timeout: 180000, maxBuffer: 65536 });
    await ownedInstallation(); attempt.installedPayload = await checkPayload(target);
  }
  stage = "installed-workflow";
  console.log("Checking the exact installed candidate with three synthetic-model workflows");
  const result = await execute(process.execPath, ["--test", "--test-concurrency=1", "--test-reporter=tap", "tests/packaged.test.mjs"],
    { cwd: workspace, env: { ...process.env, LCODEX_PACKAGE_EXECUTABLE: path.join(target, "lcodex.exe") }, windowsHide: true,
      timeout: 3 * 180000 + 90000, maxBuffer: 2 * 1024 * 1024 });
  const totals = {};
  for (const name of ["tests", "pass", "fail", "cancelled", "skipped", "todo"]) {
    const matches = [...result.stdout.matchAll(new RegExp(`^# ${name} (\\d+)\\r?$`, "gm"))];
    requireValue(matches.length === 1, "INSTALLER_TAP_INVALID"); totals[name] = Number(matches[0][1]);
  }
  requireValue(isDeepStrictEqual(totals, { tests: 3, pass: 3, fail: 0, cancelled: 0, skipped: 0, todo: 0 }), "INSTALLER_WORKFLOW_FAILED");
  attempt.workflow = totals; attempt.installedPayload = await checkPayload(target);
  stage = "retained-profile";
  protectedPath(profile, true);
  app = await _electron.launch({ executablePath: path.join(target, "lcodex.exe"), args: ["--user-data-dir=" + profile], timeout: 40000 });
  const page = await app.firstWindow(); await page.getByRole("heading", { name: "从一个本地项目开始" }).waitFor({ timeout: 40000 });
  const setup = await page.evaluate(() => window.lcodex.request({ type: "configure-budget", totalMicros: 2000000, trialMicros: 500000 }));
  requireValue(setup.ok === true, "INSTALLER_PROFILE_SETUP_FAILED"); await app.close(); app = undefined;
  retainedBefore = await hash(path.join(profile, "usage.jsonl")); attempt.retainedProfileBeforeSha256 = retainedBefore;
  stage = "uninstall"; attempt.cleanup = await uninstallOwned();
  attempt.retainedProfileAfterSha256 = await hash(path.join(profile, "usage.jsonl"));
  requireValue(attempt.retainedProfileAfterSha256 === retainedBefore, "INSTALLER_PROFILE_CHANGED");
  attempt.customProfilePreserved = true;
  requireValue(await hash(installer) === candidate.installerSha256, "INSTALLER_ARTIFACT_CHANGED");
  requireValue(await hash(evidenceFile) === candidate.evidenceSha256, "INSTALLER_EVIDENCE_CHANGED");
  attempt.status = "passed"; report.status = "passed";
} catch (error) {
  failure(error);
  // Preserve the first failure before cleanup. Do not publish child output or
  // an assertion containing application/private data.
  try { saveReport(); } catch { attempt.reportWriteFailed = true; }
} finally {
  if (app) {
    try { await app.close(); app = undefined; }
    catch (error) { attempt.closeFailure = safeCode(error); failure(error); report.status = "failed"; }
  }
  if (report.status !== "passed" && installerOwned) {
    if (!failurePersisted) attempt.cleanup = { status: "retained", code: "INSTALLER_FIRST_FAILURE_UNSAVED" };
    else {
      try { attempt.cleanup = await uninstallOwned(); }
      catch (error) { attempt.cleanup = { status: "retained", code: safeCode(error) }; }
    }
  }
  attempt.finishedAt = new Date().toISOString();
  try { saveReport(); } catch { attempt.reportWriteFailed = true; report.status = "failed"; }
  if (report.status === "passed" && run) {
    stage = "fixture-cleanup";
    try {
      verifyRun();
      if (resuming) attempt.fixtureCleanup = "retained-resumed-fixture";
      else { run.cleanup(); attempt.fixtureCleanup = "passed"; }
    } catch (error) { attempt.fixtureCleanup = safeCode(error); failure(error); attempt.status = "failed"; report.status = "failed"; }
    try { saveReport(false); } catch { attempt.reportWriteFailed = true; report.status = "failed"; }
  }
  console.log(JSON.stringify({ status: report.status, sourceCommit: candidate?.sourceCommit, candidateSha256: candidate?.installerSha256,
    workflow: attempt.workflow, failure: attempt.failure, cleanup: attempt.cleanup, fixtureCleanup: attempt.fixtureCleanup,
    ...(run && report.status !== "passed" ? { retainedFixture: path.basename(run.root) } : {}), realModel: false, cleanWindows: false }));
  if (report.status !== "passed") process.exitCode = 1;
}
