/**
 * The ui:// render module composition root (h2a spec §4.2, §7.2): binds the
 * verified asset set to the envelope validator, the `ui://` resource
 * handlers and the render tool surface so an MCP transport can compose them
 * behind one seam. The load is synchronous on purpose — the transports
 * compose the module inside their own synchronous boot (the stdio readiness
 * ACK is on disk before `runMcpStdio` returns) and `resources/read` is a
 * synchronous handler. A transport whose load fails (e.g. an
 * `integrity_mismatch`) degrades to a server without the ui:// resource and
 * tool surface rather than failing whole (§7.2).
 */

import { loadUiRenderAssetsSync, type UiRenderAssets } from "./assets.js";
import { createUiRenderValidator, type UiRenderValidator } from "./validation.js";
import {
  createUiRenderResources,
  type CreateUiRenderResourcesOptions,
  type UiRenderResources
} from "./resources.js";
import {
  createUiRenderTools,
  type UiRenderIntentConsumer,
  type UiRenderTools
} from "./tools.js";

/** Options of `createUiRenderModule`. */
export interface CreateUiRenderModuleOptions {
  /**
   * A pre-verified asset set; when omitted the module loads and verifies the
   * vendored snapshot itself (`loadUiRenderAssetsSync`).
   */
  readonly assets?: UiRenderAssets;
  /**
   * The environment the resource builder reads (theme, locale, watermark
   * gate); defaults to `process.env` (live reference).
   */
  readonly env?: Record<string, string | undefined>;
  /**
   * The server-configured intent consumer `submit_intent` forwards to (DS
   * spec §8.2 & §11.2 criterion 4); the future decision-inject seam.
   */
  readonly onIntent?: UiRenderIntentConsumer;
  /**
   * The envelope-echo threshold of `render` (§5.2); defaults to the h2a
   * frame ceiling minus 16 KiB until L3.5 fixes it from host measurement.
   */
  readonly inlineLimitBytes?: number;
}

/** The composed ui:// render module served behind the MCP transports. */
export interface UiRenderModule {
  readonly assets: UiRenderAssets;
  readonly validator: UiRenderValidator;
  readonly resources: UiRenderResources;
  readonly tools: UiRenderTools;
}

// The vendored snapshot and its compiled validator are immutable once verified. A central hosts
// one module per attached session: loading both again kept about 300 KB alive per session.
let vendored: { readonly assets: UiRenderAssets; readonly validator: UiRenderValidator } | undefined;

function vendoredDefaults(): { readonly assets: UiRenderAssets; readonly validator: UiRenderValidator } {
  // A workspace overlay is a development seam whose files may change: never shared.
  if (process.env["H2A_DS_ELEMENTS_WORKSPACE_DIR"]) {
    const assets = loadUiRenderAssetsSync();
    return { assets, validator: createUiRenderValidator({ assets }) };
  }
  if (vendored === undefined) {
    const assets = loadUiRenderAssetsSync();
    vendored = { assets, validator: createUiRenderValidator({ assets }) };
  }
  return vendored;
}

/**
 * Loads and verifies the vendored DS elements build (unless `assets` is
 * supplied) and binds the validator, resource handlers and tools to it.
 */
export function createUiRenderModule(
  options?: CreateUiRenderModuleOptions
): UiRenderModule {
  const { assets, validator } = options?.assets !== undefined
    ? { assets: options.assets, validator: createUiRenderValidator({ assets: options.assets }) }
    : vendoredDefaults();
  const resourceOptions: CreateUiRenderResourcesOptions =
    options?.env !== undefined ? { assets, env: options.env } : { assets };
  return {
    assets,
    validator,
    resources: createUiRenderResources(resourceOptions),
    tools: createUiRenderTools({
      assets,
      validator,
      ...(options?.onIntent !== undefined ? { onIntent: options.onIntent } : {}),
      ...(options?.inlineLimitBytes !== undefined
        ? { inlineLimitBytes: options.inlineLimitBytes }
        : {})
    })
  };
}
