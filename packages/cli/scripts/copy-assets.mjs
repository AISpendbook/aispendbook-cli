// Copies the price file and the savings skill into dist/ after tsc.
import { cpSync, copyFileSync, existsSync } from "node:fs";

copyFileSync("src/prices.json", "dist/prices.json");
const skill = "../savings-skill/skill";
if (!existsSync(`${skill}/SKILL.md`)) throw new Error(`Savings skill not found at ${skill}`);
cpSync(skill, "dist/skill", { recursive: true });
