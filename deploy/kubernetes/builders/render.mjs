#!/usr/bin/env node
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { validateImagePins } from "./validate-pins.mjs";

const builderDir = dirname(fileURLToPath(import.meta.url));
const digestPattern = /^sha256:[0-9a-f]{64}$/;

export function validateBuilderImageDigest(digest) {
  if (!digestPattern.test(digest || "")) {
    throw new Error("BUILDER_IMAGE_DIGEST must be a complete lowercase sha256 digest; tags and placeholders are forbidden");
  }
  return digest;
}

export function renderKustomization(template, digest) {
  validateBuilderImageDigest(digest);
  if (!template.includes("${BUILDER_IMAGE_DIGEST}")) {
    throw new Error("kustomization template is missing BUILDER_IMAGE_DIGEST");
  }
  return template.replaceAll("${BUILDER_IMAGE_DIGEST}", digest);
}

export function renderBuilders(digest, directory = builderDir) {
  validateBuilderImageDigest(digest);
  validateImagePins(readFileSync(join(directory, "image", "Containerfile"), "utf8"));
  const template = readFileSync(join(directory, "kustomization.yaml.tmpl"), "utf8");
  const renderedKustomization = renderKustomization(template, digest);
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "openmausbot-builders-"));
  try {
    for (const file of ["serviceaccount.yaml", "deployments.yaml", "services.yaml"]) {
      cpSync(join(directory, file), join(temporaryDirectory, file));
    }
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
    process.stdout.write(renderBuilders(process.env.BUILDER_IMAGE_DIGEST));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
