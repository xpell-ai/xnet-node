import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import sources from "./xpell-sources.json" with { type: "json" };

const localRoot = fileURLToPath(new URL("../.xpell-local/", import.meta.url));
mkdirSync(localRoot, { recursive: true });

for (const source of sources) {
  const name = source.name.slice("@xpell/".length);
  const destination = join(localRoot, name);
  const marker = join(destination, ".xnet-source.json");
  const patch = source.patch && fileURLToPath(new URL(source.patch, import.meta.url));
  const patchHash = patch && createHash("sha256").update(readFileSync(patch)).digest("hex");
  const record = `${JSON.stringify({ ...source, ...(patchHash && { patch_sha256: patchHash }) }, null, 2)}\n`;
  if (existsSync(destination)) {
    if (!existsSync(marker) || readFileSync(marker, "utf8") !== record) {
      throw new Error(`Move the existing ${destination} aside before changing its source pin.`);
    }
    continue;
  }

  const staging = mkdtempSync(join(localRoot, ".stage-"));
  try {
    const gitDir = join(staging, "repository.git");
    const archive = join(staging, "source.tar");
    const tree = join(staging, "source");
    mkdirSync(tree);

    execFileSync("git", ["init", "--bare", "--quiet", gitDir]);
    const git = ["--git-dir", gitDir];
    execFileSync("git", [...git, "fetch", "--quiet", "--depth=1", `https://github.com/${source.repository}.git`, source.commit]);
    const commit = execFileSync("git", [...git, "rev-parse", "FETCH_HEAD"], { encoding: "utf8" }).trim();
    if (commit !== source.commit) throw new Error(`Unexpected commit for ${source.name}: ${commit}`);
    execFileSync("git", [...git, "archive", "--output", archive, commit]);
    execFileSync("tar", ["-xf", archive, "-C", tree]);
    if (patch) {
      execFileSync("git", [...git, "--work-tree", tree, "apply", "--unidiff-zero", patch], { cwd: tree });
    }

    const manifestPath = join(tree, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.name !== source.name || manifest.license !== "MIT") {
      throw new Error(`Unexpected manifest for ${source.name} at ${commit}`);
    }
    if (manifest.version !== source.version) {
      if (manifest.version !== "2.0.8" || source.version !== "2.0.9") {
        throw new Error(`Unexpected version ${manifest.version} for ${source.name} at ${commit}`);
      }
      // Coordinate the unpublished workspace version without changing the source checkout.
      manifest.version = source.version;
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    writeFileSync(join(tree, ".xnet-source.json"), record);
    renameSync(tree, destination);
    console.log(`${source.name}@${source.version} from ${commit}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
