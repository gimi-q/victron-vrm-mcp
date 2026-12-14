// @ts-check
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import prettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

/** Globals that do not exist on Cloudflare Workers; banned in the runtime-agnostic core. */
const NODE_ONLY_GLOBALS = [
  "process",
  "Buffer",
  "__dirname",
  "__filename",
  "require",
  "module",
  "setImmediate",
  "global"
].map((name) => ({
  name,
  message: "src/vrm, src/tools, src/dto and src/sanitize must stay runtime-agnostic (no Node globals)."
}));

export default defineConfig(
  {
    ignores: ["dist/**", "coverage/**", "reports/**", ".stryker-tmp/**", "node_modules/**", ".dependency-cruiser.cjs"]
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["*.js", "*.mjs"] },
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": ["error", { prefer: "type-imports" }],
      "@typescript-eslint/no-import-type-side-effects": "error",
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/non-nullable-type-assertion-style": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      eqeqeq: ["error", "always"],
      "no-console": "error"
    }
  },
  {
    files: [
      "src/vrm/**/*.ts",
      "src/tools/**/*.ts",
      "src/dto/**/*.ts",
      "src/write/**/*.ts",
      "src/interaction.ts",
      "src/sanitize.ts",
      "src/time.ts",
      "src/units.ts"
    ],
    rules: { "no-restricted-globals": ["error", ...NODE_ONLY_GLOBALS] }
  },
  {
    // The default log sink is console.error (stderr on Node and Workers).
    files: ["src/log.ts"],
    rules: { "no-console": "off" }
  },
  {
    files: ["**/*.test.ts", "test/**/*.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/unbound-method": "off",
      "no-console": "off"
    }
  },
  prettier
);
