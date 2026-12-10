/**
 * h2a embedded gateway model catalog — H0 mirror of the published #662
 * surface (llm-mesh 0.38.15 / llm-gateway 0.23.2).
 *
 * Canonical routing knowledge stays in llm-mesh; this module only names the
 * model ids `h2a run --model` accepts and normalizes readable aliases to
 * their exact canonical id (identity-only normalization, no cross-model
 * mapping). Unknown names resolve to undefined so the exact-model default
 * never silently maps them.
 */

export const GEMINI_4_ARGON_LOW = "gemini-4-argon-low";
export const GEMINI_4_ARGON_MEDIUM = "gemini-4-argon-medium";
export const GEMINI_4_ARGON_HIGH = "gemini-4-argon-high";
export const GEMINI_4_ARGON = GEMINI_4_ARGON_HIGH;
export const GEMINI_4_NEON_LOW = "gemini-4-neon-low";
export const GEMINI_4_NEON_MEDIUM = "gemini-4-neon-medium";
export const GEMINI_4_NEON_HIGH = "gemini-4-neon-high";
export const GEMINI_4_NEON_XHIGH = "gemini-4-neon-xhigh";
export const GEMINI_4_NEON = GEMINI_4_NEON_HIGH;
export const GEMINI_4_HYDROGEN_LOW = "gemini-4-hydrogen-low";
export const GEMINI_4_HYDROGEN_MEDIUM = "gemini-4-hydrogen-medium";
export const GEMINI_4_HYDROGEN_HIGH = "gemini-4-hydrogen-high";
export const GEMINI_4_HYDROGEN_XHIGH = "gemini-4-hydrogen-xhigh";
export const GEMINI_4_HYDROGEN = GEMINI_4_HYDROGEN_HIGH;
export const GEMINI_4_CARBON = "gemini-4-carbon";
export const GEMINI_3_8_FLASH = "gemini-3.8-flash";
export const GPT_6_2_ASTRA = "gpt-6.2-astra";
export const GPT_6_1_TERRA = "gpt-6.1-terra";
export const CLAUDE_FABLE_5_1 = "claude-fable-5-1";
export const CLAUDE_FABLE_5_2 = "claude-fable-5-2";
export const MUSE_SPARK_1_3 = "muse-spark-1.3";
export const MUSE_SPARK_1_3_CONTRIBUTOR = "muse-spark-1.3-contributor";
export const MUSE_WONDER_1_0 = "muse-wonder-1.0";
export const MUSE_EMBER_1_0 = "muse-ember-1.0";
export const MUSE_EMBER_1_1 = "muse-ember-1.1";
export const MUSE_WONDER_FULL_1_0 = "muse-wonder-full-1.0";

export const GATEWAY_MODEL_IDS = [
  GEMINI_4_ARGON_LOW,
  GEMINI_4_ARGON_MEDIUM,
  GEMINI_4_ARGON_HIGH,
  GEMINI_4_NEON_LOW,
  GEMINI_4_NEON_MEDIUM,
  GEMINI_4_NEON_HIGH,
  GEMINI_4_NEON_XHIGH,
  GEMINI_4_HYDROGEN_LOW,
  GEMINI_4_HYDROGEN_MEDIUM,
  GEMINI_4_HYDROGEN_HIGH,
  GEMINI_4_HYDROGEN_XHIGH,
  GEMINI_4_CARBON,
  GEMINI_3_8_FLASH,
  GPT_6_2_ASTRA,
  GPT_6_1_TERRA,
  CLAUDE_FABLE_5_1,
  CLAUDE_FABLE_5_2,
  MUSE_SPARK_1_3,
  MUSE_SPARK_1_3_CONTRIBUTOR,
  MUSE_WONDER_1_0,
  MUSE_EMBER_1_0,
  MUSE_EMBER_1_1,
  MUSE_WONDER_FULL_1_0,
] as const;

export type GatewayModelId = (typeof GATEWAY_MODEL_IDS)[number];

export type ModelLaunchAvailability =
  | { readonly gatewayRoute: true }
  | { readonly gatewayRoute: false; readonly directProfile: "muse"; readonly reason: string };

/**
 * Declarative launch-availability flags: the mesh decides the actual
 * route. Admission here does not create a gateway route in the published
 * mesh — e.g. `muse-ember-1.0` and `muse-ember-1.1` have no
 * `DEFAULT_TARGET_MAPPINGS` entry and route via the catalog profile
 * fallback (`resolveRequestedTargets`) when a `muse` account is enrolled.
 * The pinned llm-mesh 0.38.15 catalog carries both profiles.
 */
export const MODEL_LAUNCH_AVAILABILITY: Readonly<Record<GatewayModelId, ModelLaunchAvailability>> = {
  [GEMINI_4_ARGON_LOW]: { gatewayRoute: true },
  [GEMINI_4_ARGON_MEDIUM]: { gatewayRoute: true },
  [GEMINI_4_ARGON_HIGH]: { gatewayRoute: true },
  [GEMINI_4_NEON_LOW]: { gatewayRoute: true },
  [GEMINI_4_NEON_MEDIUM]: { gatewayRoute: true },
  [GEMINI_4_NEON_HIGH]: { gatewayRoute: true },
  [GEMINI_4_NEON_XHIGH]: { gatewayRoute: true },
  [GEMINI_4_HYDROGEN_LOW]: { gatewayRoute: true },
  [GEMINI_4_HYDROGEN_MEDIUM]: { gatewayRoute: true },
  [GEMINI_4_HYDROGEN_HIGH]: { gatewayRoute: true },
  [GEMINI_4_HYDROGEN_XHIGH]: { gatewayRoute: true },
  [GEMINI_4_CARBON]: { gatewayRoute: true },
  [GEMINI_3_8_FLASH]: { gatewayRoute: true },
  [GPT_6_2_ASTRA]: { gatewayRoute: true },
  [GPT_6_1_TERRA]: { gatewayRoute: true },
  [CLAUDE_FABLE_5_1]: { gatewayRoute: true },
  [CLAUDE_FABLE_5_2]: { gatewayRoute: true },
  [MUSE_SPARK_1_3]: { gatewayRoute: true },
  [MUSE_SPARK_1_3_CONTRIBUTOR]: { gatewayRoute: true },
  [MUSE_WONDER_1_0]: { gatewayRoute: true },
  [MUSE_EMBER_1_0]: { gatewayRoute: true },
  [MUSE_EMBER_1_1]: { gatewayRoute: true },
  [MUSE_WONDER_FULL_1_0]: { gatewayRoute: true },
};

/** Readable aliases accepted by `h2a run --model` (spec §6.6). */
export const GATEWAY_MODEL_ALIASES: Readonly<Record<string, GatewayModelId>> =
  {
    "gemini-4-argon": GEMINI_4_ARGON_HIGH,
    "gemini-4-argon-high": GEMINI_4_ARGON_HIGH,
    "gemini-4-argon-medium": GEMINI_4_ARGON_MEDIUM,
    "gemini-4-argon-low": GEMINI_4_ARGON_LOW,
    "gemini-argon": GEMINI_4_ARGON_HIGH,
    "gemini-argon-high": GEMINI_4_ARGON_HIGH,
    "gemini-argon-medium": GEMINI_4_ARGON_MEDIUM,
    "gemini-argon-low": GEMINI_4_ARGON_LOW,
    argon: GEMINI_4_ARGON_HIGH,
    "argon-high": GEMINI_4_ARGON_HIGH,
    "argon-medium": GEMINI_4_ARGON_MEDIUM,
    "argon-low": GEMINI_4_ARGON_LOW,
    "gemini-4-neon": GEMINI_4_NEON_HIGH,
    "gemini-4-neon-xhigh": GEMINI_4_NEON_XHIGH,
    "gemini-4-neon-high": GEMINI_4_NEON_HIGH,
    "gemini-4-neon-medium": GEMINI_4_NEON_MEDIUM,
    "gemini-4-neon-low": GEMINI_4_NEON_LOW,
    "gemini-neon": GEMINI_4_NEON_HIGH,
    "gemini-neon-xhigh": GEMINI_4_NEON_XHIGH,
    "gemini-neon-high": GEMINI_4_NEON_HIGH,
    "gemini-neon-medium": GEMINI_4_NEON_MEDIUM,
    "gemini-neon-low": GEMINI_4_NEON_LOW,
    neon: GEMINI_4_NEON_HIGH,
    "neon-xhigh": GEMINI_4_NEON_XHIGH,
    "neon-high": GEMINI_4_NEON_HIGH,
    "neon-medium": GEMINI_4_NEON_MEDIUM,
    "neon-low": GEMINI_4_NEON_LOW,
    "gemini-4-hydrogen": GEMINI_4_HYDROGEN_HIGH,
    "gemini-4-hydrogen-xhigh": GEMINI_4_HYDROGEN_XHIGH,
    "gemini-4-hydrogen-high": GEMINI_4_HYDROGEN_HIGH,
    "gemini-4-hydrogen-medium": GEMINI_4_HYDROGEN_MEDIUM,
    "gemini-4-hydrogen-low": GEMINI_4_HYDROGEN_LOW,
    "gemini-hydrogen": GEMINI_4_HYDROGEN_HIGH,
    "gemini-hydrogen-xhigh": GEMINI_4_HYDROGEN_XHIGH,
    "gemini-hydrogen-high": GEMINI_4_HYDROGEN_HIGH,
    "gemini-hydrogen-medium": GEMINI_4_HYDROGEN_MEDIUM,
    "gemini-hydrogen-low": GEMINI_4_HYDROGEN_LOW,
    hydrogen: GEMINI_4_HYDROGEN_HIGH,
    "hydrogen-xhigh": GEMINI_4_HYDROGEN_XHIGH,
    "hydrogen-high": GEMINI_4_HYDROGEN_HIGH,
    "hydrogen-medium": GEMINI_4_HYDROGEN_MEDIUM,
    "hydrogen-low": GEMINI_4_HYDROGEN_LOW,
    "gemini-4-carbon": GEMINI_4_CARBON,
    "gemini-4-carbon-high": GEMINI_4_CARBON,
    "gemini-4-carbon-medium": GEMINI_4_CARBON,
    "gemini-4-carbon-low": GEMINI_4_CARBON,
    "gemini-carbon": GEMINI_4_CARBON,
    "gemini-carbon-high": GEMINI_4_CARBON,
    carbon: GEMINI_4_CARBON,
    "carbon-high": GEMINI_4_CARBON,
    "carbon-medium": GEMINI_4_CARBON,
    "carbon-low": GEMINI_4_CARBON,
    "gemini-3.8-flash": GEMINI_3_8_FLASH,
    "gemini-3.8-flash-high": GEMINI_3_8_FLASH,
    flash: GEMINI_3_8_FLASH,
    "flash-high": GEMINI_3_8_FLASH,
    "gpt-6.2-astra": GPT_6_2_ASTRA,
    "gpt-6.1-terra": GPT_6_1_TERRA,
    "claude-fable-5-1": CLAUDE_FABLE_5_1,
    "claude-fable-5.1": CLAUDE_FABLE_5_1,
    "fable-5-1": CLAUDE_FABLE_5_1,
    "fable-5.1": CLAUDE_FABLE_5_1,
    "fable5.1": CLAUDE_FABLE_5_1,
    fable51: CLAUDE_FABLE_5_1,
    "claude-fable-5-2": CLAUDE_FABLE_5_2,
    "claude-fable-5.2": CLAUDE_FABLE_5_2,
    "fable-5-2": CLAUDE_FABLE_5_2,
    "fable-5.2": CLAUDE_FABLE_5_2,
    "fable5.2": CLAUDE_FABLE_5_2,
    fable52: CLAUDE_FABLE_5_2,
    fable: CLAUDE_FABLE_5_2,
    "muse-spark-1.3": MUSE_SPARK_1_3,
    "muse-spark-1.3-contributor": MUSE_SPARK_1_3_CONTRIBUTOR,
    "muse-spark": MUSE_SPARK_1_3,
    spark: MUSE_SPARK_1_3,
    "muse-wonder-1.0": MUSE_WONDER_1_0,
    "muse-wonder": MUSE_WONDER_1_0,
    "muse-ember-1.0": MUSE_EMBER_1_0,
    "muse-ember-1.1": MUSE_EMBER_1_1,
    "muse-ember": MUSE_EMBER_1_0,
    wonder: MUSE_WONDER_1_0,
    "muse-wonder-full-1.0": MUSE_WONDER_FULL_1_0,
    "muse-wonder-full": MUSE_WONDER_FULL_1_0,
    "wonder-full": MUSE_WONDER_FULL_1_0,
  };

export function isKnownGatewayModel(value: string): value is GatewayModelId {
  return (GATEWAY_MODEL_IDS as readonly string[]).includes(value);
}

/** Identity-only normalization: alias → canonical id, else undefined. */
export function resolveGatewayModelAlias(
  value: string,
): GatewayModelId | undefined {
  const key = value.trim().toLowerCase();
  return Object.hasOwn(GATEWAY_MODEL_ALIASES, key)
    ? GATEWAY_MODEL_ALIASES[key]
    : undefined;
}

/**
 * Claude-family gateway mapping (spec §6.6, owner mapping 2026-11-18):
 * requested alias family → cloud slot (Gemini) and Muse slot. Effort is
 * advisory; the mesh validates it against transport capability. Unmentioned
 * legacy families keep llm-mesh's own table and are absent here by design.
 */
export type ClaudeGatewaySlot = {
  readonly cloud: GatewayModelId;
  readonly cloudEffort: string;
  readonly muse: GatewayModelId;
  readonly museEffort: string;
};

export const CLAUDE_GATEWAY_MODEL_MAP: Readonly<
  Record<string, ClaudeGatewaySlot>
> = {
  "opus-5.5/base": {
    cloud: GEMINI_4_NEON_MEDIUM,
    cloudEffort: "medium",
    muse: MUSE_WONDER_1_0,
    museEffort: "high",
  },
  "opus-5.5/medium": {
    cloud: GEMINI_4_NEON_MEDIUM,
    cloudEffort: "medium",
    muse: MUSE_WONDER_1_0,
    museEffort: "high",
  },
  // Owner 09/12: Claude Code Opus 5.5 high maps to Muse Ember 1.1 max
  // on the muse leg (cloud/codex legs keep the mesh canonical routes).
  "opus-5.5/high": {
    cloud: GEMINI_4_NEON_HIGH,
    cloudEffort: "high",
    muse: MUSE_EMBER_1_1,
    museEffort: "max",
  },
  "opus-5.5/xhigh": {
    cloud: GEMINI_4_NEON_XHIGH,
    cloudEffort: "xhigh",
    muse: MUSE_WONDER_FULL_1_0,
    museEffort: "max",
  },
  "opus-5.5/max": {
    cloud: GEMINI_4_NEON_XHIGH,
    cloudEffort: "xhigh",
    muse: MUSE_WONDER_FULL_1_0,
    museEffort: "max",
  },
  "opus-5.5/low": {
    cloud: GEMINI_4_NEON_LOW,
    cloudEffort: "low",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "medium",
  },
  "sonnet-5.5/base": {
    cloud: GEMINI_4_HYDROGEN_MEDIUM,
    cloudEffort: "medium",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "high",
  },
  "sonnet-5.5/high": {
    cloud: GEMINI_4_HYDROGEN_HIGH,
    cloudEffort: "high",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "xhigh",
  },
  "sonnet-5.5/xhigh": {
    cloud: GEMINI_4_HYDROGEN_XHIGH,
    cloudEffort: "xhigh",
    muse: MUSE_WONDER_1_0,
    museEffort: "max",
  },
  "sonnet-5.5/max": {
    cloud: GEMINI_4_HYDROGEN_XHIGH,
    cloudEffort: "xhigh",
    muse: MUSE_WONDER_FULL_1_0,
    museEffort: "max",
  },
  "sonnet-5.5/medium": {
    cloud: GEMINI_4_HYDROGEN_MEDIUM,
    cloudEffort: "medium",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "high",
  },
  "sonnet-5.5/low": {
    cloud: GEMINI_4_HYDROGEN_LOW,
    cloudEffort: "low",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "medium",
  },
  "haiku-5.5/base": {
    cloud: GEMINI_4_HYDROGEN_MEDIUM,
    cloudEffort: "medium",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "high",
  },
  "haiku-5.5/high": {
    cloud: GEMINI_4_HYDROGEN_HIGH,
    cloudEffort: "high",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "xhigh",
  },
  "haiku-5.5/xhigh": {
    cloud: GEMINI_4_HYDROGEN_XHIGH,
    cloudEffort: "xhigh",
    muse: MUSE_WONDER_1_0,
    museEffort: "max",
  },
  "haiku-5.5/max": {
    cloud: GEMINI_4_HYDROGEN_XHIGH,
    cloudEffort: "xhigh",
    muse: MUSE_WONDER_FULL_1_0,
    museEffort: "max",
  },
  "haiku-5.5/medium": {
    cloud: GEMINI_4_HYDROGEN_MEDIUM,
    cloudEffort: "medium",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "high",
  },
  "haiku-5.5/low": {
    cloud: GEMINI_4_HYDROGEN_LOW,
    cloudEffort: "low",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "medium",
  },
  "fable-5.1/base": {
    cloud: GEMINI_4_ARGON,
    cloudEffort: "high",
    muse: MUSE_WONDER_1_0,
    museEffort: "max",
  },
  "fable-5.1/medium": {
    cloud: GEMINI_4_ARGON,
    cloudEffort: "high",
    muse: MUSE_WONDER_1_0,
    museEffort: "high",
  },
  "fable-5.1/high": {
    cloud: GEMINI_4_ARGON,
    cloudEffort: "high",
    muse: MUSE_WONDER_1_0,
    museEffort: "max",
  },
  "fable-5.1/xhigh": {
    cloud: GEMINI_4_ARGON,
    cloudEffort: "high",
    muse: MUSE_WONDER_1_0,
    museEffort: "max",
  },
  "fable-5.1/max": {
    cloud: GEMINI_4_ARGON,
    cloudEffort: "high",
    muse: MUSE_WONDER_1_0,
    museEffort: "max",
  },
  "fable-5.1/low": {
    cloud: GEMINI_4_ARGON,
    cloudEffort: "high",
    muse: MUSE_WONDER_1_0,
    museEffort: "medium",
  },
  "fable-5.2/base": {
    cloud: GEMINI_4_CARBON,
    cloudEffort: "medium",
    muse: GEMINI_4_CARBON,
    museEffort: "max",
  },
  "fable-5.2/medium": {
    cloud: GEMINI_4_CARBON,
    cloudEffort: "medium",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "high",
  },
  "fable-5.2/high": {
    cloud: GEMINI_4_CARBON,
    cloudEffort: "high",
    muse: GEMINI_4_CARBON,
    museEffort: "max",
  },
  "fable-5.2/xhigh": {
    cloud: GEMINI_4_CARBON,
    cloudEffort: "high",
    muse: GEMINI_4_CARBON,
    museEffort: "max",
  },
  "fable-5.2/max": {
    cloud: GEMINI_4_CARBON,
    cloudEffort: "high",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "max",
  },
  "fable-5.2/low": {
    cloud: GEMINI_4_CARBON,
    cloudEffort: "low",
    muse: MUSE_SPARK_1_3_CONTRIBUTOR,
    museEffort: "medium",
  },
};

const CLAUDE_LAUNCH_ALIAS_TO_FAMILY: Readonly<Record<string, string>> = {
  // Claude Code model ids normalize onto the opus-5.5 map family, with
  // and without the effort suffix (owner 09/12).
  "opus-5.5": "opus-5.5/base",
  "claude-opus-5-5": "opus-5.5/base",
  "claude-opus-5-5-low": "opus-5.5/low",
  "claude-opus-5-5-medium": "opus-5.5/medium",
  "claude-opus-5-5-high": "opus-5.5/high",
  "claude-opus-5-5-xhigh": "opus-5.5/xhigh",
  "claude-opus-5-5-max": "opus-5.5/max",
  "claude-fable-5-1": "fable-5.1/base",
  "claude-fable-5-1-medium": "fable-5.1/medium",
  "claude-fable-5-1-high": "fable-5.1/high",
  "claude-fable-5-1-xhigh": "fable-5.1/xhigh",
  "claude-fable-5-1-max": "fable-5.1/max",
  "claude-fable-5-1-low": "fable-5.1/low",
  "claude-fable-5-2": "fable-5.2/base",
  "claude-fable-5-2-medium": "fable-5.2/medium",
  "claude-fable-5-2-high": "fable-5.2/high",
  "claude-fable-5-2-xhigh": "fable-5.2/xhigh",
  "claude-fable-5-2-max": "fable-5.2/max",
  "claude-fable-5-2-low": "fable-5.2/low",
};

export function claudeGatewaySlot(
  family: string,
): ClaudeGatewaySlot | undefined {
  const rawKey = family.trim().toLowerCase();
  const key = Object.hasOwn(CLAUDE_LAUNCH_ALIAS_TO_FAMILY, rawKey)
    ? CLAUDE_LAUNCH_ALIAS_TO_FAMILY[rawKey]!
    : rawKey;
  return Object.hasOwn(CLAUDE_GATEWAY_MODEL_MAP, key)
    ? CLAUDE_GATEWAY_MODEL_MAP[key]
    : undefined;
}

const CLAUDE_SLOT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const CLAUDE_SLOT_EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

/**
 * Resolve a slot from a requested model id plus the effort carried
 * separately from the id (Claude Code sends the bare id and the effort in
 * `output_config.effort`). An explicit valid effort rung wins over an
 * effort suffix on the id; with neither, the family `base` slot applies.
 * The `${family}/${effort}` key is built from the same alias table as
 * {@link claudeGatewaySlot}, so `claude-opus-5-5` + `high`,
 * `claude-opus-5-5-high` and `opus-5.5/high` all resolve alike.
 */
export function claudeGatewaySlotFor(
  model: string,
  effort?: string,
): ClaudeGatewaySlot | undefined {
  const raw = model.trim().toLowerCase();
  if (!raw) return undefined;
  const explicit = effort?.trim().toLowerCase();
  const explicitEffort = explicit
    && (CLAUDE_SLOT_EFFORTS as readonly string[]).includes(explicit)
    ? explicit
    : undefined;
  const slash = raw.indexOf("/");
  if (slash > 0) {
    const familyBase = raw.slice(0, slash);
    if (Object.hasOwn(CLAUDE_GATEWAY_MODEL_MAP, `${familyBase}/base`)) {
      const familyEffort = raw.slice(slash + 1);
      const rung = explicitEffort
        ?? ((CLAUDE_SLOT_EFFORTS as readonly string[]).includes(familyEffort)
          || familyEffort === "base"
          ? familyEffort
          : undefined);
      const key = rung ? `${familyBase}/${rung}` : raw;
      return Object.hasOwn(CLAUDE_GATEWAY_MODEL_MAP, key)
        ? CLAUDE_GATEWAY_MODEL_MAP[key]
        : undefined;
    }
  }
  const suffix = CLAUDE_SLOT_EFFORT_SUFFIX.exec(raw);
  const baseId = suffix ? raw.slice(0, raw.length - suffix[0].length) : raw;
  const aliased = Object.hasOwn(CLAUDE_LAUNCH_ALIAS_TO_FAMILY, baseId)
    ? CLAUDE_LAUNCH_ALIAS_TO_FAMILY[baseId]!
    : undefined;
  const familyBase = aliased
    ? aliased.slice(0, aliased.lastIndexOf("/"))
    : Object.hasOwn(CLAUDE_GATEWAY_MODEL_MAP, `${baseId}/base`)
      ? baseId
      : undefined;
  if (!familyBase) return undefined;
  const rung = explicitEffort ?? suffix?.[1];
  const key = rung ? `${familyBase}/${rung}` : `${familyBase}/base`;
  return Object.hasOwn(CLAUDE_GATEWAY_MODEL_MAP, key)
    ? CLAUDE_GATEWAY_MODEL_MAP[key]
    : undefined;
}
