# Conditions and structured Agent outputs

New Condition blocks use version 2. A saved version 1 block keeps its text `contains` predicate, with the original case-sensitivity setting. To change it, open its settings, select **Upgrade to Condition v2**, review the configuration, and save the Workflow. Existing Runs keep their frozen block contracts.

Condition v2 hands the exact incoming text to the `true` or `false` route. Enable the error connector and connect it to handle an evaluation failure in the graph. An unhandled error fails the Run. Run and Conversation activity show the selected route, logical visit number, and any safe error category.

## Simple comparison

Choose text, incoming JSON, or a directly connected Join. For structured input, a field path such as `["findings", 0, "score"]` selects a value. An empty path selects the entire input.

- **Contains** and **Does not contain** compare strings.
- **Equals** and **Does not equal** compare scalar values with exact types. The number `1`, string `"1"`, and Boolean `true` are distinct.
- **Greater than**, **Greater than or equal**, **Less than**, and **Less than or equal** compare two numbers or two strings.
- **Is empty** accepts null and tests the length or size of strings, lists, and objects. A missing field or incompatible type is an error.
- **Exists** and **Does not exist** test for field presence. A present null value exists.

Enter comparison values in JSON form, including quotes around strings. String comparisons default to case-sensitive. Clearing the setting lowercases both strings using Unicode default case mapping. String ordering compares UTF-16 code units.

## Advanced expressions

Contract 1 accepts Boolean `&&`, `||`, and `!`; scalar `==` and `!=`; numeric and string `<`, `<=`, `>`, and `>=`; numeric `+`, `-`, `*`, `/`, and `%`; and parentheses. Use JSON string, number, Boolean, and null literals. Numbers are finite IEEE 754 doubles. Non-finite arithmetic results fail. Every completed expression must return an actual Boolean.

Use dot fields or brackets with a string key or zero-based list index. For example, `json.findings[0].score >= 80`. Use `has(json.score)` to guard against a missing field and `json.score == null` to test an existing null. Other uses of a missing value fail. A Boolean conjunction or disjunction skips the right operand when the left operand determines the result.

Use `.size()` on lists, objects, or strings. String sizes count UTF-16 code units. Lists support `.filter(item, predicate)`, `.count(item, predicate)`, `.exists(item, predicate)`, and `.all(item, predicate)`. Predicates must produce Booleans. On an empty list, `exists` is false and `all` is true.

| Variable | Value |
| --- | --- |
| `input` | Exact incoming text |
| `json` | Parsed incoming JSON in JSON input mode |
| `inputs` | List of `{sourceNodeId, value}` in Join input mode |
| `initialInput` | Original frozen Workflow input text when explicitly enabled |
| `outputs` | Map of explicitly selected publishing Agent node IDs as authored in the local Workflow to their latest available successful text |
| `iteration` | Logical visits to this Condition in this Run, starting at 1 |
| `run.contextVersion` | Context contract version, currently `1` |

Runtime validates the Join envelope against the expected scoped branch IDs and the activations from the current fan-out. It then parses each branch's JSON output and exposes the local ID of the block connected to the Join as `inputs[].sourceNodeId`. If that block is a reusable Workflow, the ID is the authored ID of the reusable block in the Join's Workflow. Runtime sorts `inputs` by these authored IDs in ascending UTF-16 code unit order, which is also the order used by the editor's sample builder.

Standalone and reusable invocations of the same Workflow can use the same source-specific expression. For example, `inputs.exists(r, r.sourceNodeId == "reviewer-a" && r.value.verdict == "agree")` reads the verdict from the authored `reviewer-a` branch. Identity comes from the frozen graph and its activation evidence. Any `sourceNodeId` inside the branch's JSON stays under `value`.

The Condition retains the original Join output for downstream use. The envelope and execution evidence keep the scoped runtime IDs, and the evidence also retains each branch's activation ID. Repeated invocations have separate provenance. A configured variable can be unavailable on a specific path. Use `has` for guarded access.

The **Test expression** panel accepts text or JSON, a sample Join envelope, original input, selected Agent outputs, and an iteration. **Load majority voting example** fills the sample and the expression draft. The test requires repository access and uses the production evaluator with supplied data. It does not store samples or start a Run.

## Structured Agent output

Use the Agent block's **Agent output contract** setting. A text block uses ordinary output. Structured JSON creates an Agent v5 definition with a Workflow-authored schema. ADT keeps exact successful response text and checks the final result after any tool turns. Invalid JSON and valid JSON that fails schema validation have separate failure categories. Invalid output cannot enter Join or published context. A tool-free Agent with an invalid output can be deliberately retried using Run recovery. Existing journal safeguards continue to govern Agents with tool grants.

The supported keywords have JSON Schema Draft 2020-12 semantics within this subset:

- `type` supports object, array, string, number, integer, boolean, and null.
- Objects support `properties`, `required`, and Boolean `additionalProperties`.
- Arrays support an `items` schema and `minItems` and `maxItems`.
- Scalar schemas support `enum`. Numeric schemas support inclusive `minimum` and `maximum`. String schemas support `minLength` and `maxLength` in Unicode code points.
- Schema references, recursive contracts, patterns, and other keywords are rejected.

ADT includes schema instructions for supported output configurations and checks the final response regardless of provider formatting. Tool-free Ollama accepts the schema through `format`. Tool-free OpenAI Responses, journaled OpenAI Chat Completions, and Anthropic Messages use provider schema formatting for documented compatible models and strict object schemas. When the call or schema falls outside those compatibility rules, the provider receives the instructions. Tool-enabled model turns rely on the final ADT check. See [provider formatting rules](../adt-runtime/src/workflow-structured-data.ts).

## Bounds and recovery

The production and editor evaluators cap expressions at 4,096 characters, 256 syntax nodes, 24 levels, and 8,192 evaluation operations, with a 50 ms evaluator safeguard. Data is limited to 256 KiB of UTF-8 text per evaluation, 24 JSON nesting levels, 256 entries per collection, and 8,192 parsed values per JSON document. Schemas are limited to 16 KiB, eight nesting levels, and 128 schema nodes. The schema validator uses the existing Zod runtime to validate the supported keywords.

The parser rejects duplicate object keys, prototype-bearing keys, malformed JSON, and non-finite numbers. The evaluator can read only the listed values and predicate bindings. It cannot invoke host code or interpret strings as expressions. Each decision commits with digests and source activation IDs in the existing Workflow checkpoint history. Retries and Runtime replacement preserve the visit count and committed route. Incompatible version changes require a new contract version or explicit cutover. The Workflow's maximum block execution setting remains in force.

### Evaluator selection

[cel-js 8.0.0](https://github.com/marcbachmann/cel-js) is MIT-licensed, dependency-free, and documents parse-time structural limits and modern Node support. [Buf CEL 0.6.2](https://www.npmjs.com/package/@bufbuild/cel) is Apache-2.0 and brings the CEL spec and RE2 packages. Neither public interface documents the complete operation and allocation bounds required across nested comprehensions for this contract. ADT implements the grammar above as a deliberately limited CEL-style interpreter with a shared operation budget. It does not include CEL's integer variants, literals for constructing collections, regex operations, host functions, or wider standard library.

## Example

The [three-reviewer quality loop](examples/three-reviewer-quality-loop/) provides a Workflow and four Agent definitions. Reviewers independently receive the current audit, original request, and explicitly attached evidence. The Join collects feedback and the first Condition applies majority voting with a critical-objection veto.

```text
inputs.size() == 3 &&
inputs.count(r, r.value.verdict == "agree") >= 2 &&
!inputs.exists(r, r.value.blocking)
```

For ordinary majority voting omit the veto. For unanimity require `inputs.all(r, r.value.verdict == "agree")` after checking the expected size. Abstentions never contribute to agreement.

On success, Select Output retrieves the Primary Agent's exact audit. On failure, the next Condition counts unsuccessful rounds. `iteration >= 3` permits two revisions and hands the third unsuccessful review to a human. Every revision receives current Join feedback, including dissent, and the Primary's explicitly selected previous audit. The accepted route makes no additional Agent call.
