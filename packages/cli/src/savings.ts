/**
 * The savings skill installer and the local record that report --compare splits on: when the skill
 * was installed (and removed), and named markers the user sets, like git tags for usage.
 * Everything stays in the state directory (~/.aispendbook/savings.json); nothing is uploaded.
 */
import { basename, join, relative } from "node:path";

import { DEFAULTS } from "./config.js";
import type { Clock, FileSystem } from "./types.js";

export interface SavingsState {
  skill: { installedAt: string | null; uninstalledAt: string | null; path: string | null };
  markers: Record<string, string>; // name -> ISO timestamp
}

export interface SavingsStateRepository {
  load(): Promise<SavingsState>;
  save(state: SavingsState): Promise<void>;
}

export class FileSavingsState implements SavingsStateRepository {
  private readonly path: string;

  constructor(private readonly fs: FileSystem, stateDir: string) {
    this.path = join(stateDir, DEFAULTS.savingsFileName);
  }

  async load(): Promise<SavingsState> {
    try {
      const s = JSON.parse(await this.fs.readText(this.path)) as Partial<SavingsState>;
      const skill = s.skill ?? { installedAt: null, uninstalledAt: null, path: null };
      return {
        skill: { installedAt: skill.installedAt ?? null, uninstalledAt: skill.uninstalledAt ?? null, path: skill.path ?? null },
        markers: s.markers && typeof s.markers === "object" ? s.markers : {},
      };
    } catch {
      return { skill: { installedAt: null, uninstalledAt: null, path: null }, markers: {} };
    }
  }

  async save(state: SavingsState): Promise<void> {
    await this.fs.writeText(this.path, `${JSON.stringify(state, null, 2)}\n`);
  }
}

export interface InstallResult {
  path: string;
  files: number;
  installedAt: string;
  alreadyInstalled: boolean;
}

export interface SkillInstaller {
  install(): Promise<InstallResult>;
  uninstall(): Promise<{ path: string; removed: boolean; uninstalledAt: string }>;
}

/**
 * Copies the skill folder into <skills dir>/<skill name>/ and records the first install time. A
 * reinstall over a live install refreshes the files and keeps the original time, so the comparison
 * split does not move; an install after an uninstall starts a new period.
 */
export class FileSkillInstaller implements SkillInstaller {
  constructor(
    private readonly fs: FileSystem,
    private readonly sourceDir: string,
    private readonly skillsDir: string,
    private readonly state: SavingsStateRepository,
    private readonly clock: Clock,
  ) {}

  private target(): string {
    return join(this.skillsDir, DEFAULTS.skillName);
  }

  async install(): Promise<InstallResult> {
    const files = await this.fs.listFiles(this.sourceDir, () => true);
    if (!files.some((f) => f.path.endsWith("SKILL.md"))) throw new Error(`No SKILL.md in ${this.sourceDir}`);
    const target = this.target();
    for (const f of files) await this.fs.writeText(join(target, relative(this.sourceDir, f.path)), await this.fs.readText(f.path));
    const s = await this.state.load();
    const live = s.skill.installedAt !== null && s.skill.uninstalledAt === null;
    if (!live) s.skill = { installedAt: this.clock.now().toISOString(), uninstalledAt: null, path: target };
    else s.skill.path = target;
    await this.state.save(s);
    return { path: target, files: files.length, installedAt: s.skill.installedAt as string, alreadyInstalled: live };
  }

  async uninstall(): Promise<{ path: string; removed: boolean; uninstalledAt: string }> {
    const s = await this.state.load();
    const saved = s.skill.path;
    // Only ever delete a folder with the skill's own name, whatever the state file says.
    const target = saved && basename(saved) === DEFAULTS.skillName ? saved : this.target();
    const removed = await this.fs.isDirectory(target);
    if (removed) await this.fs.removeDir(target);
    const at = this.clock.now().toISOString();
    if (s.skill.installedAt && !s.skill.uninstalledAt) s.skill.uninstalledAt = at;
    await this.state.save(s);
    return { path: target, removed, uninstalledAt: at };
  }
}
