import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("los cambios del setup no se le atribuyen al modelo, y se puede volver a ese punto", () => {
  const dir = mkdtempSync(join(tmpdir(), "becario-"));
  const sh = (s: string) => {
    const p = Bun.spawnSync(["bash", "-ec", s], { cwd: dir });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString();
  };
  const collector = join(mkdtempSync(join(tmpdir(), "becario-")), "cambios.mjs");
  copyFileSync(join(import.meta.dir, "../vm/cambios.mjs.txt"), collector);
  const changed = () => JSON.parse(sh(`${process.execPath} ${collector} becario-base`)).map((c: any) => [c.path, c.content]);
  sh(`git init -q; echo '{}' > package.json; echo a > a.txt; echo b > b.txt; git add -A; git -c user.name=x -c user.email=x@x commit -qm uno
    echo '{"x":1}' > package.json; echo lock > bun.lock
    git add -A && git update-ref refs/tags/becario-base $(git write-tree)`);
  expect(changed()).toEqual([]);
  sh("echo cambio > a.txt; rm b.txt; echo n > nuevo.txt");
  expect(changed()).toEqual([["a.txt", "cambio\n"], ["b.txt", null], ["nuevo.txt", "n\n"]]);
  sh("git read-tree --reset -u becario-base && git clean -fdq");
  expect(sh("ls; cat package.json a.txt")).toBe('a.txt\nb.txt\nbun.lock\npackage.json\n{"x":1}\na\n');
});
