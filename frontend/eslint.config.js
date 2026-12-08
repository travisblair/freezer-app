import tseslint from "typescript-eslint";
import solid from "eslint-plugin-solid";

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
);
