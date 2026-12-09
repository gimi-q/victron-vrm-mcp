export default {
  extends: ["@commitlint/config-conventional"],
  // Local integration merges were recorded as "merge: B1-X ..." before this rule existed; treat them
  // like git's own "Merge branch ..." subjects, which commitlint already ignores.
  ignores: [/** @param {string} message */ (message) => message.startsWith("merge: ")],
  rules: {
    // Subjects may start with a file or acronym (README, ADR-006, CONTRIBUTING-TOOLS.md).
    "subject-case": [2, "never", ["start-case", "pascal-case", "upper-case"]],
    "header-max-length": [2, "always", 100],
    "body-max-line-length": [1, "always", 200]
  }
};
