import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import rule from "./no-createeffect-in-components.js";

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: "latest",
    sourceType: "module",
    parser: tseslint.parser,
  },
});

ruleTester.run("no-createeffect-in-components", rule, {
  valid: [
    // Other solid-js primitives (and local helpers) are fine.
    `import { createSignal, onCleanup } from "solid-js";
     const [count, setCount] = createSignal(0);
     onCleanup(() => setCount(0));`,
    // A locally-defined createEffect is not solid-js's.
    `const createEffect = (fn) => fn();
     createEffect(() => {});`,
    // An import of the same name from another module is not solid-js's.
    `import { createEffect } from "some-other-lib";
     createEffect(() => {});`,
  ],
  invalid: [
    {
      // Scar repro: dead-sentinel early-return effect inside a component.
      code: `import { createEffect } from "solid-js";
       createEffect(() => {
         if (props.sentinel) return;
       });`,
      errors: [{ messageId: "noCreateEffect" }],
    },
    {
      // Aliased import must still be caught.
      code: `import { createEffect as effect } from "solid-js";
       effect(() => props.value);`,
      errors: [{ messageId: "noCreateEffect" }],
    },
  ],
});
