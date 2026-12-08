import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import rule from "./no-api-prefix-passthrough.js";

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: "latest",
    sourceType: "module",
    parser: tseslint.parser,
  },
});

ruleTester.run("no-api-prefix-passthrough", rule, {
  valid: [
    // Transport paths are relative to the BASE already applied in src/api.ts.
    `import { request } from "./api";
     request("newest?limit=20");`,
    `import { api } from "../api";
     api.getItems();`,
    // A literal that is not a transport argument is fine.
    `const label = "/api is the prefix";`,
    // Same literal passed to a non-transport function is not our concern.
    `import { request } from "./http";
     request("/api/newest");`,
    `request("/api/newest");`,
  ],
  invalid: [
    {
      // Scar repro: the double-prefix /api/api/newest class.
      code: `import { request } from "./api";
       request("/api/newest?limit=20");`,
      errors: [{ messageId: "apiPrefixPassthrough" }],
    },
    {
      // Methods on the imported transport binding are transported too.
      code: `import { api } from "../api";
       api.searchItems("/api/search-items");`,
      errors: [{ messageId: "apiPrefixPassthrough" }],
    },
    {
      // Template literals count.
      code: `import { request } from "./api";
       request(\`/api/items/\${id}\`);`,
      errors: [{ messageId: "apiPrefixPassthrough" }],
    },
  ],
});
