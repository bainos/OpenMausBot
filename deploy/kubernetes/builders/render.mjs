#!/usr/bin/env node
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { validateImagePins } from "./validate-pins.mjs";

const builderDir = dirname(fileURLToPath(import.meta.url));
const controllerConfigDir = join(builderDir, "../../../packages/computer-controller/config");
const digestPattern = /^sha256:[0-9a-f]{64}$/;

function validateDigest(variable, digest) {
  if (!digestPattern.test(digest || "")) {
    throw new Error(`${variable} must be a complete lowercase sha256 digest; tags and placeholders are forbidden`);
  }
  return digest;
}

export function validateBuilderImageDigest(digest) {
  return validateDigest("BUILDER_IMAGE_DIGEST", digest);
}

export function validateControllerImageDigest(digest) {
  return validateDigest("CONTROLLER_IMAGE_DIGEST", digest);
}

export function renderKustomization(template, builderDigest, controllerDigest) {
  validateBuilderImageDigest(builderDigest);
  validateControllerImageDigest(controllerDigest);
  for (const variable of ["BUILDER_IMAGE_DIGEST", "CONTROLLER_IMAGE_DIGEST"]) {
    if (!template.includes(`\${${variable}}`)) {
      throw new Error(`kustomization template is missing ${variable}`);
    }
  }
  return template
    .replaceAll("${BUILDER_IMAGE_DIGEST}", builderDigest)
    .replaceAll("${CONTROLLER_IMAGE_DIGEST}", controllerDigest);
}

export function renderBuilders(builderDigest, controllerDigest, directory = builderDir) {
  validateBuilderImageDigest(builderDigest);
  validateControllerImageDigest(controllerDigest);
  validateImagePins(readFileSync(join(directory, "image", "Containerfile"), "utf8"));
  const template = readFileSync(join(directory, "kustomization.yaml.tmpl"), "utf8");
  const renderedKustomization = renderKustomization(template, builderDigest, controllerDigest);
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "openmausbot-builders-"));
  try {
    for (const file of ["serviceaccount.yaml", "pki.yaml", "deployments.yaml", "services.yaml"]) {
      cpSync(join(directory, file), join(temporaryDirectory, file));
    }
    cpSync(controllerConfigDir, join(temporaryDirectory, "controller"), { recursive: true });
    writeFileSync(join(temporaryDirectory, "kustomization.yaml"), renderedKustomization);
    const result = spawnSync("kubectl", ["kustomize", temporaryDirectory], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`local kustomize render failed: ${result.stderr.trim()}`);
    }
    return result.stdout;
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(renderBuilders(process.env.BUILDER_IMAGE_DIGEST, process.env.CONTROLLER_IMAGE_DIGEST));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
