# Workflow Condition evaluator design record

**Status:** Historical implementation/design rationale; not the current authoring contract.

When Condition v2 was introduced, ADT evaluated existing CEL implementations against the need for a deliberately bounded, side-effect-free expression contract.

- `cel-js` 8.0.0 was MIT-licensed, dependency-free, and documented parse-time structural limits and modern Node support.
- `@bufbuild/cel` 0.6.2 was Apache-2.0 and provided the CEL specification plus RE2 packages.
- Neither public interface documented the complete operation/allocation bounds ADT required across nested comprehensions.

ADT therefore implemented the narrower CEL-style grammar described by the authoring contract, with shared evaluation budgets and without the wider CEL integer variants, collection-construction literals, regex operations, arbitrary host functions, or broader standard library.

This rationale explains the original implementation choice only. The evaluator implementation/library remains replaceable as long as the current [Condition and structured Agent output contract](workflow-conditions.md) is preserved.
