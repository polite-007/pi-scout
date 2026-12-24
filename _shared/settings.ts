/**
 * Shared `settings.json` access for every extension in this package.
 *
 * All configuration lives in one file — `~/.pi/agent/settings.json` by default
 * — under the `redteam` key. Extensions read it through here rather than each
 * parsing the file themselves: the path resolution, the "missing or malformed
 * file means no configuration" rule, and the blank-string handling are the
 * same everywhere, and were previously copy-pasted per tool (where the copies
 * had already drifted — two of them pointed users at a `config/config.yaml`
 * that nothing reads).
 *
 * ## Why settings.json and not the environment
 *
 * Configuration used to be readable from `REDTEAM_*` variables, with the
 * environment winning over the file. That made "which key is actually in use?"
 * unanswerable without knowing which shell launched the agent, and could
 * silently disagree with what the user thought they had configured. One
 * source — the file — means one place to look.
 *
 * `PI_SETTINGS_PATH` is the single whole-setting variable read from the
 * environment, on purpose: it *locates* the config file, it does not carry
 * configuration. Without it there would be no way to point the tools at a
 * file during tests.
 *
 * ## Environment-variable references inside values
 *
 * The file stays the only place that decides *what* is configured — but a
 * value may *reference* an environment variable, so secrets can live outside
 * a file that gets synced or committed. `getSettingString` expands the
 * standard shell forms:
 *
 * - `$NAME` and `${NAME}` — replaced by `process.env.NAME`
 * - `$$` — a literal `$` (escape hatch for values that need one)
 *
 * A reference to a variable that is unset or empty makes the whole setting
 * count as unconfigured, mirroring the blank-string rule: the literal text
 * `$FOFA_KEY` must never be sent to an API as if it were a key. The file
 * still names which variable it wants, so "which key is in use" remains
 * answerable from one place.
 */
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Settings = Record<string, unknown>;

/** Shell rules for an environment-variable name. */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Expand `$NAME` / `${NAME}` environment references in `value`.
 *
 * Returns `undefined` when any referenced variable is unset or empty — the
 * caller's "no configuration" answer, not a half-expanded string. `$` that
 * does not start a reference (a trailing `$`, `${unclosed`, `$1`) is kept
 * literally; `$$` collapses to `$`.
 */
export function expandEnvVars(value: string): string | undefined {
  let out = "";
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch !== "$") {
      out += ch;
      i += 1;
      continue;
    }

    const next = value[i + 1];

    // `$$` escapes to a literal `$`.
    if (next === "$") {
      out += "$";
      i += 2;
      continue;
    }

    // `${NAME}` — braces allow refs inside longer words, e.g. pre-${N}-post.
    if (next === "{") {
      const end = value.indexOf("}", i + 2);
      const name = end === -1 ? "" : value.slice(i + 2, end);
      if (!ENV_NAME_RE.test(name)) {
        out += ch; // not a reference: keep the `$` literally
        i += 1;
        continue;
      }
      const resolved = process.env[name];
      if (resolved === undefined || resolved === "") return undefined;
      out += resolved;
      i = end + 1;
      continue;
    }

    // Bare `$NAME` — longest run of name characters after the `$`.
    const name = next === undefined ? "" : value.slice(i + 1).match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0] ?? "";
    if (name === "") {
      out += ch; // trailing `$`, `$1`, `$ ` … stays literal
      i += 1;
      continue;
    }
    const resolved = process.env[name];
    if (resolved === undefined || resolved === "") return undefined;
    out += resolved;
    i += 1 + name.length;
  }
  return out;
}

/**
 * The settings file every extension reads: `PI_SETTINGS_PATH` if set, else
 * `~/.pi/agent/settings.json`.
 */
export function resolveSettingsPath(): string {
  return (
    process.env.PI_SETTINGS_PATH || join(homedir(), ".pi", "agent", "settings.json")
  );
}

/**
 * Parse the settings file.
 *
 * Returns `null` when the file is missing, unreadable, or not valid JSON. All
 * three degrade the same way on purpose — "no configuration" — because none of
 * them are actionable to a tool and a broken file must not crash one.
 *
 * Not cached: a user who fixes their key mid-session should not have to
 * restart the agent for the next tool call to see it.
 */
export function readSettings(): Settings | null {
  const path = resolveSettingsPath();
  try {
    if (!existsSync(path)) return null;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    // Arrays and primitives are valid JSON but are never a settings object.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Settings;
  } catch {
    return null;
  }
}

/**
 * Read a dotted path out of a parsed settings object, e.g.
 * `getSettingString(settings, "redteam.httpx.proxy")`.
 *
 * Returns `undefined` for anything that is not a non-blank string: a missing
 * key, a wrong type, or whitespace. Callers apply their own defaults, so they
 * never have to distinguish "absent" from "blank" — neither is configuration.
 *
 * Environment references (`$NAME`, `${NAME}`) in the value are expanded; a
 * reference to an unset or empty variable makes the setting unconfigured.
 */
export function getSettingString(
  settings: Settings | null,
  path: string
): string | undefined {
  let node: unknown = settings;
  for (const segment of path.split(".")) {
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as Settings)[segment];
  }
  if (typeof node !== "string") return undefined;
  const trimmed = node.trim();
  if (trimmed === "") return undefined;

  const expanded = expandEnvVars(trimmed);
  if (expanded === undefined) return undefined;
  return expanded.trim() || undefined;
}
