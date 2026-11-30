import pc from "picocolors";
import { loadConfig } from "../config/config.js";

/**
 * Look of the wizard: Nerd Font icons when the terminal font has them (config `icons: nerd`,
 * asked once), a banner and a status panel. Plain text otherwise, so nothing ever shows as boxes.
 */
const NERD = {
  review: "", // nf-oct-git_pull_request
  gitlab: "",
  github: "",
  git: "",
  llm: "", // nf-fa-microchip
  conventions: "", // book
  zones: "", // map
  weights: "", // balance scale
  memory: "", // database
  type: "", // tag
  remove: "", // trash
  exit: "", // sign out
  ok: "",
  missing: "",
  sync: "",
} as const;
export type IconName = keyof typeof NERD;

export const nerdIcons = () => loadConfig().icons === "nerd";

/** "<icon> " with Nerd Fonts, "" without (labels stay readable either way). */
export function icon(name: IconName): string {
  return nerdIcons() ? `${NERD[name]} ` : "";
}

/** A sample for the one-time font check. */
export const iconSample = () => [NERD.review, NERD.git, NERD.llm, NERD.memory, NERD.ok].join("  ");

const BANNER = [
  "██╗   ██╗ ██████╗ ██╗      ██████╗ ███╗   ██╗████████╗",
  "╚██╗ ██╔╝██╔═══██╗██║     ██╔═══██╗████╗  ██║╚══██╔══╝",
  " ╚████╔╝ ██║   ██║██║     ██║   ██║██╔██╗ ██║   ██║   ",
  "  ╚██╔╝  ██║   ██║██║     ██║   ██║██║╚██╗██║   ██║   ",
  "   ██║   ╚██████╔╝███████╗╚██████╔╝██║ ╚████║   ██║   ",
  "   ╚═╝    ╚═════╝ ╚══════╝ ╚═════╝ ╚═╝  ╚═══╝   ╚═╝   ",
];
// Top to bottom: a cyan → magenta fade, one color per row.
const ROW_COLORS = [pc.cyan, pc.cyan, pc.blue, pc.blue, pc.magenta, pc.magenta];

/** Clears the screen and prints the banner (one line on a narrow terminal). TTY only. */
export function header(subtitle: string): void {
  if (!process.stdout.isTTY) return;
  const cols = process.stdout.columns ?? 80;
  process.stdout.write("\x1b[2J\x1b[3J\x1b[H"); // clear screen + scrollback, cursor home
  if (cols >= BANNER[0]!.length + 4) {
    console.log();
    BANNER.forEach((row, i) => console.log(`  ${ROW_COLORS[i]!(row)}`));
    console.log(`  ${pc.dim(subtitle)}\n`);
  } else {
    console.log(`\n  ${pc.bold(pc.cyan("YOLONT"))}  ${pc.dim(subtitle)}\n`);
  }
}

const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** A rounded panel of "label  value" rows, as wide as the terminal allows (max 100). */
export function panel(title: string, rows: [string, string][]): void {
  if (!process.stdout.isTTY) return;
  const width = Math.min((process.stdout.columns ?? 80) - 4, 100);
  const labelW = Math.max(...rows.map(([l]) => visible(l).length));
  const line = (content: string) => {
    const pad = Math.max(0, width - 4 - visible(content).length);
    return `  ${pc.dim("│")} ${content}${" ".repeat(pad)} ${pc.dim("│")}`;
  };
  const top = `─ ${title} `;
  console.log(`  ${pc.dim("╭")}${pc.dim(top)}${pc.dim("─".repeat(Math.max(0, width - 2 - top.length)))}${pc.dim("╮")}`);
  for (const [l, v] of rows) {
    const label = l.padEnd(labelW + (l.length - visible(l).length));
    const room = width - 6 - labelW;
    const value = visible(v).length > room ? `${visible(v).slice(0, Math.max(0, room - 1))}…` : v;
    console.log(line(`${pc.dim(label)}  ${value}`));
  }
  console.log(`  ${pc.dim("╰")}${pc.dim("─".repeat(width - 2))}${pc.dim("╯")}`);
}
