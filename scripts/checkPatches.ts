// `bun install` only warns when a patchedDependencies key names a version that is not installed, and installs the
// package unpatched. This fails instead, so an upgrade cannot drop a patch without notice.
import pkg from "../package.json" with { type: "json" };

for (const key of Object.keys(pkg.patchedDependencies)) {
  const at = key.lastIndexOf("@");
  const name = key.slice(0, at);
  const installed: { version: string } = await Bun.file(
    new URL(`../node_modules/${name}/package.json`, import.meta.url),
  ).json();
  if (installed.version !== key.slice(at + 1)) {
    console.error(
      `patchedDependencies["${key}"] is not applied: ${name} ${installed.version} is installed. Port the patch to that version.`,
    );
    process.exitCode = 1;
  }
}
