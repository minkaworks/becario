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
  const added = () => JSON.parse(sh(`${process.execPath} ${collector} becario-base`)).map((c: { path: string; added: number }) => [c.path, c.added]);
  const changed = () => JSON.parse(sh(`${process.execPath} ${collector} becario-base`)).map((c: any) => [c.path, c.content]);
  sh(`git init -q; echo '{}' > package.json; echo a > a.txt; echo b > b.txt; git add -A; git -c user.name=x -c user.email=x@x commit -qm uno
    echo '{"x":1}' > package.json; echo lock > bun.lock
    git add -A && git update-ref refs/tags/becario-base $(git write-tree)`);
  expect(changed()).toEqual([]);
  sh("echo cambio > a.txt; rm b.txt; echo n > nuevo.txt");
  expect(changed()).toEqual([["a.txt", "cambio\n"], ["b.txt", null], ["nuevo.txt", "n\n"]]);
  // «+» más el texto de cada línea agregada.
  expect(added()).toEqual([["a.txt", 7], ["b.txt", 0], ["nuevo.txt", 2]]);
  sh("git read-tree --reset -u becario-base && git clean -fdq");
  expect(sh("ls; cat package.json a.txt")).toBe('a.txt\nb.txt\nbun.lock\npackage.json\n{"x":1}\na\n');
  // Una línea en un archivo grande es un cambio chico.
  sh("seq 1 99999 > grande.txt; git add -A; git update-ref refs/tags/becario-base $(git write-tree); echo fin >> grande.txt");
  expect(added()).toEqual([["grande.txt", 4]]);
});
