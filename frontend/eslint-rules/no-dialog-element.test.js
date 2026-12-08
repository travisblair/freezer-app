import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import rule from "./no-dialog-element.js";

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: "latest",
    sourceType: "module",
    parser: tseslint.parser,
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

ruleTester.run("no-dialog-element", rule, {
  valid: [
    // BaseModal is the one modal primitive.
    `const modal = <BaseModal open={true} onClose={close} />;`,
    // A string mentioning the element is not a JSX element.
    `const html = "<dialog open>";`,
  ],
  invalid: [
    {
      code: `const modal = <dialog open />;`,
      errors: [{ messageId: "dialogElement" }],
    },
    {
      // Component form is the same escape hatch by another name.
      code: `const modal = <Dialog open />;`,
      errors: [{ messageId: "dialogElement" }],
    },
  ],
});
