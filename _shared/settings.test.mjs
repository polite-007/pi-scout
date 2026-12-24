/**
 * Tests for the shared settings loader's environment-variable expansion.
 *
 * Run with: `node --test _shared/settings.test.mjs`
 *
 * `getSettingString` is the single choke point every extension reads string
 * config through, so expanding `$NAME` / `${NAME}` there covers all tools at
 * once. The `loadFofaConfig` cases at the bottom pin the behaviour through a
 * real consumer, and double as the regression test for "a file that names a
 * variable still answers 'which key is in use' from one place".
 *
 * Every test pins PI_SETTINGS_PATH and snapshots/restores the env names it
 * touches, so no case can read the developer's real settings.json or leak a
 * variable into a neighbouring test.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandEnvVars, getSettingString, readSettings } from "./settings.ts";
import { loadFofaConfig } from "./fofa-config.ts";

/** Env names these tests set; snapshotted and restored around each body. */
const ENV_NAMES = ["FOFA_KEY", "PROXY_HOST", "EMPTY_VAR", "PI_SETTINGS_PATH"];

function withEnv(env, body) {
  const saved = {};
  for (const key of ENV_NAMES) saved[key] = process.env[key];
  for (const key of ENV_NAMES) delete process.env[key];
  Object.assign(process.env, env);
  try {
    body();
  } finally {
    for (const key of ENV_NAMES) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function tempSettings(content) {
  const dir = mkdtempSync(join(tmpdir(), "envref-settings-"));
  const file = join(dir, "settings.json");
  writeFileSync(file, content, "utf8");
  return { file, dir };
}

/* ------------------------------------------------------------------ *
 * expandEnvVars — the shell forms
 * ------------------------------------------------------------------ */

test("expandEnvVars: $NAME and ${NAME} expand a set variable", () => {
  withEnv({ FOFA_KEY: "abc123" }, () => {
    assert.equal(expandEnvVars("$FOFA_KEY"), "abc123");
    assert.equal(expandEnvVars("${FOFA_KEY}"), "abc123");
  });
});

test("expandEnvVars: expands inside longer words", () => {
  withEnv({ PROXY_HOST: "proxy.local" }, () => {
    assert.equal(
      expandEnvVars("socks5://${PROXY_HOST}:1080"),
      "socks5://proxy.local:1080",
    );
    assert.equal(expandEnvVars("pre-$PROXY_HOST-post"), "pre-proxy.local-post");
  });
});

test("expandEnvVars: a reference to an unset variable makes the value unconfigured", () => {
  // undefined, not the literal text: `$FOFA_KEY` must never reach an API.
  withEnv({}, () => {
    assert.equal(expandEnvVars("$FOFA_KEY"), undefined);
    assert.equal(expandEnvVars("${FOFA_KEY}"), undefined);
    assert.equal(expandEnvVars("pre-$FOFA_KEY-post"), undefined);
  });
});

test("expandEnvVars: an empty variable is treated like an unset one", () => {
  // `FOFA_KEY= pi …` sets the name to "" — that is not a usable key either.
  withEnv({ FOFA_KEY: "" }, () => {
    assert.equal(expandEnvVars("$FOFA_KEY"), undefined);
  });
});

test("expandEnvVars: `$` that starts no reference stays literal", () => {
  withEnv({ FOFA_KEY: "abc123" }, () => {
    assert.equal(expandEnvVars("100$"), "100$");
    assert.equal(expandEnvVars("${unclosed"), "${unclosed");
    assert.equal(expandEnvVars("a$1b"), "a$1b"); // names cannot start with a digit
    assert.equal(expandEnvVars("$"), "$");
  });
});

test("expandEnvVars: $$ escapes to a literal dollar sign", () => {
  withEnv({ FOFA_KEY: "abc123" }, () => {
    assert.equal(expandEnvVars("$$"), "$");
    assert.equal(expandEnvVars("$$FOFA_KEY"), "$FOFA_KEY"); // escaped, not expanded
    assert.equal(expandEnvVars("cost: 5$$"), "cost: 5$");
  });
});

test("expandEnvVars: multiple references in one value", () => {
  withEnv({ FOFA_KEY: "abc123", PROXY_HOST: "p.local" }, () => {
    assert.equal(expandEnvVars("$FOFA_KEY@${PROXY_HOST}:1080"), "abc123@p.local:1080");
  });
});

test("expandEnvVars: any unset ref poisons the whole value", () => {
  withEnv({ FOFA_KEY: "abc123" }, () => {
    assert.equal(expandEnvVars("$FOFA_KEY:$MISSING"), undefined);
  });
});

/* ------------------------------------------------------------------ *
 * getSettingString — expansion wired into the shared choke point
 * ------------------------------------------------------------------ */

test("getSettingString: expands env references in settings values", () => {
  withEnv({ FOFA_KEY: "abc123" }, () => {
    const { file, dir } = tempSettings(
      JSON.stringify({ redteam: { fofa: { key: "$FOFA_KEY" } } }),
    );
    try {
      process.env.PI_SETTINGS_PATH = file;
      assert.equal(getSettingString(readSettings(), "redteam.fofa.key"), "abc123");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("getSettingString: blank settings values and unset refs are both unconfigured", () => {
  withEnv({ FOFA_KEY: "abc123" }, () => {
    const { file, dir } = tempSettings(
      JSON.stringify({
        redteam: { fofa: { key: "  ", baseUrl: "$MISSING_VAR" } },
      }),
    );
    try {
      process.env.PI_SETTINGS_PATH = file;
      const settings = readSettings();
      assert.equal(getSettingString(settings, "redteam.fofa.key"), undefined);
      assert.equal(getSettingString(settings, "redteam.fofa.baseUrl"), undefined);
      assert.equal(getSettingString(settings, "redteam.fofa.nope"), undefined);
      assert.equal(getSettingString(settings, "redteam"), undefined); // object, not string
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("getSettingString: surrounding whitespace around a ref is trimmed after expansion", () => {
  withEnv({ FOFA_KEY: "abc123" }, () => {
    const { file, dir } = tempSettings(
      JSON.stringify({ redteam: { fofa: { key: "  $FOFA_KEY  " } } }),
    );
    try {
      process.env.PI_SETTINGS_PATH = file;
      assert.equal(getSettingString(readSettings(), "redteam.fofa.key"), "abc123");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------ *
 * loadFofaConfig — pinned through a real consumer
 * ------------------------------------------------------------------ */

test("loadFofaConfig: key sourced from $FOFA_KEY in the settings file", () => {
  withEnv({ FOFA_KEY: "from-env-value" }, () => {
    const { file, dir } = tempSettings(
      JSON.stringify({ redteam: { fofa: { key: "$FOFA_KEY" } } }),
    );
    try {
      process.env.PI_SETTINGS_PATH = file;
      assert.deepEqual(loadFofaConfig(), {
        key: "from-env-value",
        baseUrl: "https://fofa.info",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadFofaConfig: file with $FOFA_KEY but env unset is not configured", () => {
  withEnv({}, () => {
    const { file, dir } = tempSettings(
      JSON.stringify({ redteam: { fofa: { key: "$FOFA_KEY" } } }),
    );
    try {
      process.env.PI_SETTINGS_PATH = file;
      assert.equal(loadFofaConfig(), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadFofaConfig: literal key still wins with env set but unreferenced", () => {
  // The file decides what is configured: an exported FOFA_KEY that the file
  // does not reference must not leak into the tool.
  withEnv({ FOFA_KEY: "from-env-value" }, () => {
    const { file, dir } = tempSettings(
      JSON.stringify({ redteam: { fofa: { key: "from-settings" } } }),
    );
    try {
      process.env.PI_SETTINGS_PATH = file;
      assert.deepEqual(loadFofaConfig(), {
        key: "from-settings",
        baseUrl: "https://fofa.info",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadFofaConfig: baseUrl can mix a literal with a reference", () => {
  withEnv({ PROXY_HOST: "mirror.example" }, () => {
    const { file, dir } = tempSettings(
      JSON.stringify({
        redteam: { fofa: { key: "k", baseUrl: "https://${PROXY_HOST}" } },
      }),
    );
    try {
      process.env.PI_SETTINGS_PATH = file;
      assert.deepEqual(loadFofaConfig(), {
        key: "k",
        baseUrl: "https://mirror.example",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
