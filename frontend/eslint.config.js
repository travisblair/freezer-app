import tseslint from "typescript-eslint";
import solid from "eslint-plugin-solid";
import noSilentCatch from "./eslint-rules/no-silent-catch.js";
import noCreateEffectInComponents from "./eslint-rules/no-createeffect-in-components.js";
import noDialogElement from "./eslint-rules/no-dialog-element.js";
import noApiPrefixPassthrough from "./eslint-rules/no-api-prefix-passthrough.js";

// Local plugin: rules that encode recurring correction classes from the
// style guide. Each rule has a RuleTester scar repro in eslint-rules/.
const freezerLocal = {
  meta: { name: "eslint-plugin-freezer-local", version: "1.0.0" },
  rules: {
    "no-silent-catch": noSilentCatch,
    "no-createeffect-in-components": noCreateEffectInComponents,
    "no-dialog-element": noDialogElement,
    "no-api-prefix-passthrough": noApiPrefixPassthrough,
  },
};

// Raw network access belongs to the transport layer only. Scoped to app
// source: Playwright specs (e2e/) and the cache-busting service worker
// (public/sw.js) legitimately drive/answer the real HTTP API directly.
const transportGlobals = [
  {
    name: "fetch",
    message: "Use the transport layer in src/api.ts instead of calling fetch directly.",
  },
  {
    name: "XMLHttpRequest",
    message: "Use the transport layer in src/api.ts instead of XMLHttpRequest.",
  },
];

// Components render; timers belong to a hook or shared helper (see
// src/hooks/useItemSearch.ts for the debounce shape).
const componentBannedGlobals = [
  ...transportGlobals,
  {
    name: "setTimeout",
    message: "Move timers into a hook or shared helper — components render.",
  },
  {
    name: "setInterval",
    message: "Move timers into a hook or shared helper — components render.",
  },
  {
    name: "requestAnimationFrame",
    message: "Move animation scheduling into a hook or shared helper — components render.",
  },
  {
    name: "requestIdleCallback",
    message: "Move idle scheduling into a hook or shared helper — components render.",
  },
];

// Type policy: typescript-eslint's NON-type-aware recommended set only.
// `tsc` (run via `npm run build`) remains the type gate; enabling the project
// service here would duplicate it and make lint slow and project-graph-coupled.
export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "playwright-report/**",
      "test-results/**",
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    ...solid.configs["flat/recommended"],
    languageOptions: {
      ...solid.configs["flat/recommended"].languageOptions,
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
  },
  {
    plugins: { "freezer-local": freezerLocal },
    rules: {
      "freezer-local/no-silent-catch": "error",
      "freezer-local/no-dialog-element": "error",
      "freezer-local/no-api-prefix-passthrough": "error",
    },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-globals": ["error", ...transportGlobals],
    },
  },
  {
    files: ["src/components/**/*.{ts,tsx}"],
    rules: {
      "freezer-local/no-createeffect-in-components": "error",
      "no-restricted-globals": ["error", ...componentBannedGlobals],
    },
  },
  {
    // App shell components at src root (App.tsx) are components too: the
    // timer/network ban must not have a hole there. Hooks stay allowed
    // (useAppTimers is the sanctioned home for the shell's timers, F29).
    // no-createeffect-in-components stays components-only — the shell may
    // own effects.
    files: ["src/*.tsx"],
    rules: {
      "no-restricted-globals": ["error", ...componentBannedGlobals],
    },
  },
  {
    // The transport layer is the one file allowed to touch the network.
    files: ["src/api.ts"],
    rules: {
      "no-restricted-globals": "off",
    },
  },
);
